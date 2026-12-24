// 全部使用合成响应，验证报表轮询、跨期拒绝和下载隔离。
const test=require('node:test'),assert=require('node:assert/strict')
const ts=require('typescript'),fs=require('node:fs')
function load(file){
 const out={}
 new Function('exports','require',ts.transpileModule(fs.readFileSync('src/lib/ads/'+file+'.ts','utf8'),
  {compilerOptions:{module:1,target:9}}).outputText)(out,n=>n.startsWith('.')?load(n):require(n))
 return out
}
const period={startDate:'2026-12-09',endDate:'2026-12-15'}
const reportId='11111111-1111-1111-1111-111111111111'
const complete={...period,reportId,status:'COMPLETED',configuration:{reportTypeId:'spSearchTerm',timeUnit:'SUMMARY'},url:'https://example.s3.amazonaws.com/test'}
const creds={externalId:'1',clientId:'fixture'}
function mock(report,calls){
 return async(url,opt)=>{
   const u=new URL(url)
   if(u.pathname.endsWith('/token'))return Response.json({access_token:'mock'})
   if(u.pathname.endsWith('/profiles'))return Response.json([{countryCode:'US',currencyCode:'USD',profileId:1,accountInfo:{marketplaceStringId:'ATVPDKIKX0DER'}}])
   calls.push(u.pathname)
   if(u.pathname==='/sp/campaignNegativeKeywords/list')return Response.json({campaignNegativeKeywords:[
     {campaignId:'100',keywordText:'example',state:'ENABLED',matchType:'NEGATIVE_PHRASE'},
     {campaignId:'101',keywordText:'example',state:'ENABLED',matchType:'NEGATIVE_EXACT'}
   ]})
   if(u.pathname==='/sp/negativeKeywords/list')return Response.json({negativeKeywords:[
     {campaignId:'100',adGroupId:'200',keywordText:'example',state:'ENABLED',matchType:'NEGATIVE_EXACT'}
   ]})
   if(u.pathname==='/sp/keywords/list')return Response.json({keywords:[
     {campaignId:'100',adGroupId:'200',keywordText:'EXAMPLE',state:'ENABLED',matchType:'EXACT'},
     {campaignId:'100',adGroupId:'201',keywordText:'example',state:'PAUSED',matchType:'BROAD'}
   ]})
   if(u.pathname==='/reporting/reports')return Response.json({detail:'duplicate '+reportId},{status:425})
   if(u.pathname.endsWith(reportId))return Response.json(report)
   assert.equal(opt.headers,undefined)
   assert.equal(opt.redirect,'error')
   return new Response(require('node:zlib').gzipSync(JSON.stringify([{campaignName:'Campaign',adGroupName:'Group',campaignId:'100',adGroupId:'200',searchTerm:'example',cost:1,clicks:2,sales7d:5,purchases7d:1,impressions:20}])))
 }
}
test('same profile and window reuse duplicate report, no signed URL returned',async()=>{
 const lib=load('live-report'),calls=[],request=mock(complete,calls)
 const now=Date.now
 try{
  await Promise.all([1,2].map(()=>lib.readSearchReport(creds,request,period)))
  assert.equal(calls.length,1)
  Date.now=()=>now()+20000
  const result=await lib.readSearchReport(creds,request,period)
  assert.equal(result.items[0].acos,20)
  const {groupReference}=load('live-read')
  assert.equal(result.sources[0].ref,groupReference('1','100','200'))
  assert.notEqual(result.sources[0].ref,groupReference('2','100','200'))
  assert.notEqual(result.sources[0].ref,groupReference('1','101','200'))
  assert.deepEqual(result.sources[0].items,[{...result.items[0],keywordState:'否定精准启用、活动否定词组启用、精准启用'}])
  assert.equal(result.configurationComplete,true)
  assert.deepEqual(result.checked,['关键词读取 2 条','广告组否定词读取 1 条','活动否定词读取 2 条'])
  assert.equal(calls.length,6)
  assert.doesNotMatch(JSON.stringify(result),/amazonaws|11111111/)
  assert.equal(result.cachedResult,false)
  Date.now=()=>now()+60000
  const reused=await lib.readSearchReport(creds,request,period)
  assert.equal(reused.cachedResult,true)
  assert.equal(reused.downloadedAt,result.downloadedAt)
  assert.equal(calls.length,6)
  Date.now=()=>Date.parse(result.downloadedAt)+900000
  const refreshed=await lib.readSearchReport(creds,request,period)
  assert.equal(refreshed.cachedResult,false)
  assert.notEqual(refreshed.downloadedAt,result.downloadedAt)
  assert.equal(calls.length,11)
 }finally{Date.now=now}
})
test('reject wrong date or non-S3 destination before download',async()=>{
 for(const patch of [{startDate:'2026-01-01'},{url:'https://invalid.example/report'}]){
  const lib=load('live-report'),calls=[],request=mock({...complete,...patch},calls)
  const now=Date.now
  try{
   await lib.readSearchReport(creds,request,period)
   Date.now=()=>now()+20000
   await assert.rejects(lib.readSearchReport(creds,request,period))
   assert.equal(calls.length,2)
  }finally{Date.now=now}
 }
})

test('Pacific day boundary and throttling keep a single request',async()=>{
 const lib=load('live-report')
 assert.deepEqual(lib.reportWindow(new Date('2026-12-24T07:00:00Z')),period)
 const calls=[]
 const request=async(url,opt)=>{
  if(String(url).endsWith('/reporting/reports')){calls.push('throttled');return new Response('',{status:429})}
  return mock(complete,calls)(url,opt)
 }
 for(let i=0;i<2;i++)assert.equal((await lib.readSearchReport(creds,request,period)).status,'pending')
 assert.deepEqual(calls,['throttled'])
})
test('previous reporting day survives both Pacific clock changes',()=>{
 const {reportWindow}=load('live-report')
 assert.deepEqual(reportWindow(new Date('2026-03-09T07:15:00Z'),true),{startDate:'2026-02-22',endDate:'2026-02-28'})
 assert.deepEqual(reportWindow(new Date('2026-11-02T07:30:00Z'),true),{startDate:'2026-10-17',endDate:'2026-10-23'})
})
test('invalid resume id cannot start an external request',async()=>{
 const {readSearchReport}=load('live-report')
 let calls=0
 await assert.rejects(readSearchReport(creds,async()=>{calls++},period,undefined,{scope:'test',resumeId:'invalid'}),/断点/)
 assert.equal(calls,0)
})
test('polling stays pinned across Pacific midnight and rejects expired or mixed windows',()=>{
 const {resumeWindow}=load('live-report')
 const midnight=new Date('2026-12-24T08:00:01Z')
 const latest=resumeWindow(undefined,midnight,true)
 assert.deepEqual(latest,{startDate:'2026-12-17',endDate:'2026-12-23'})
 assert.deepEqual(resumeWindow(latest,new Date('2026-12-25T08:01:00Z'),true),latest)
 assert.throws(()=>resumeWindow(latest,midnight),/不匹配/)
 assert.throws(()=>resumeWindow(period,midnight,true),/不匹配/)
 assert.deepEqual(resumeWindow(period,midnight),period)
 assert.deepEqual(resumeWindow(undefined,midnight),{startDate:'2026-12-10',endDate:'2026-12-16'})
 assert.throws(()=>resumeWindow({...period,endDate:'2026-12-16'},midnight),/不匹配/)
 assert.throws(()=>resumeWindow(period,new Date('2026-12-25T08:01:00Z')),/过期/)
})
test('negative list remains visible when positive keyword reads throttle',async()=>{
 const lib=load('live-report'),base=mock(complete,[])
 const request=async(url,options)=>String(url).endsWith('/sp/keywords/list')?new Response('',{status:429}):base(url,options)
 const result=await lib.readSearchReport(creds,request,period,undefined,{scope:'negative-only',resumeId:reportId,save:async()=>{},clear:async()=>{}})
 assert.equal(result.configurationComplete,false)
 assert.deepEqual(result.checked,['关键词读取失败','广告组否定词读取 1 条','活动否定词读取 2 条'])
 assert.equal(result.sources[0].items[0].keywordState,'否定精准启用、活动否定词组启用')
 assert.equal(result.items[0].keywordState,undefined)
})
test('online report version is computed before raw rows are discarded and scoped to the local account',async()=>{
 const lib=load('live-report')
 const read=accountId=>lib.readSearchReport(creds,mock(complete,[]),period,undefined,
   {scope:'fixture',resumeId:reportId,save:async()=>{},clear:async()=>{}},
   {accountId,compute:rows=>accountId+'-'+rows.length})
 const first=await read('first')
 assert.equal(first.version,'first-1')
 assert.equal((await read('second')).version,'second-1')
 assert.equal(first.rows,undefined)
})

test('replacement checkpoint never reuses a previous job result',async()=>{
 const lib=load('live-report'),calls=[],saved=[]
 const checkpoint={scope:'worker',resumeId:reportId,save:async()=>{},clear:async()=>{}}
 const archive=async id=>saved.push(id)
 await lib.readSearchReport(creds,mock(complete,calls),period,archive,checkpoint)
 const next='22222222-2222-2222-2222-222222222222'
 const request=async(url,opt)=>String(url).endsWith(next)?Response.json({...complete,reportId:next}):mock(complete,calls)(url,opt)
 await lib.readSearchReport(creds,request,period,archive,{...checkpoint,resumeId:next})
 assert.deepEqual(saved,[reportId,next])
})

test('queue age uses Amazon submission time and slows polling without exposing job ID',async()=>{
 for(const [age,seconds] of [[null,20],[1,20],[5,60],[45,120]]){
   const lib=load('live-report')
   const input={...complete,status:'PENDING',createdAt:age===null?undefined:new Date(Date.now()-age*60000).toISOString()}
   const pending=await lib.readSearchReport(creds,mock(input,[]),period,undefined,
     {scope:'pending',resumeId:reportId,save:async()=>{},clear:async()=>{}})
   assert.equal(pending.ageMinutes,age)
   assert.equal(pending.platformReceipt.reportSuffix,reportId.slice(-6))
   assert.equal(pending.platformReceipt.platformCreatedAt,input.createdAt)
   assert.equal(pending.retrySeconds,seconds)
   assert.doesNotMatch(JSON.stringify(pending),/11111111|amazonaws/)
 }
})
test('failed poll cannot turn into a phantom queued response on immediate retry',async()=>{
 const lib=load('live-report'),calls=[]
 const bad=mock({...complete,status:'FAILED'},calls)
 const cursor={scope:'failed',resumeId:reportId,save:async()=>{},clear:async()=>{}}
 for(let i=0;i<2;i++)await assert.rejects(lib.readSearchReport(creds,bad,period,undefined,cursor))
 assert.equal(calls.length,2)
})

test('account version change discards cached results even when profile ID stays the same',async()=>{
 const lib=load('live-report'),calls=[]
 const read=accountVersion=>lib.readSearchReport(creds,mock(complete,calls),period,undefined,
   {scope:'same',resumeId:reportId,save:async()=>{},clear:async()=>{}},
   {accountId:'account',accountVersion,compute:()=>accountVersion})
 assert.equal((await read('before')).version,'before')
 assert.equal((await read('after')).version,'after')
 assert.equal(calls.filter(path=>path.endsWith(reportId)).length,2)
})
test('US order boundaries follow both Pacific DST transitions',()=>{
 const {orderWindow}=load('live-report')
 for(const [date,hours] of [['2026-03-19',167],['2026-11-12',169]]){
   const {orderedAt}=orderWindow(new Date(date+'T12:00:00Z'))
   assert.equal((orderedAt.lt-orderedAt.gte)/3600000,hours)
 }
})
test('recent order coverage uses local calendar boundaries and preserves yesterday across midnight',()=>{
 const {orderWindow}=load('live-report')
 for(const [date,hours] of [['2026-03-12',167],['2026-11-05',169]]){
   const now=new Date(date+'T12:00:00Z')
   const range=orderWindow(now,false,true)
   assert.equal((range.orderedAt.lt-range.orderedAt.gte)/3600000,hours)
   assert.deepEqual(orderWindow(new Date(+now+86400000),true,true),range)
   assert.equal(+orderWindow(now).orderedAt.lt,+range.orderedAt.gte)
 }
})
test('long retry remains intact and invalid delay never creates an unusable checkpoint',async()=>{
 for(const [hint,seconds] of [['3000000',3000000],['9999999999999999999999',60]]){
   const lib=load('live-report')
   const request=(url,opt)=>String(url).endsWith('/reporting/reports')?
     new Response('',{status:429,headers:{'retry-after':hint}}):mock(complete,[])(url,opt)
   const result=await lib.readSearchReport(creds,request,period)
   assert.equal(result.state,'throttled')
   assert.equal(result.retrySeconds,seconds)
 }
})
test('live and worker coalesce only concurrent POSTs for the same verified account version',async()=>{
 for(const changed of [false,true]){
   const {readSearchReport}=load('live-report')
   const calls=[],saved=[]
   const fallback=mock(complete,[])
   let release
   const gate=new Promise(resolve=>{release=resolve})
   const request=async(url,opt)=>{
     if(!String(url).endsWith('/reporting/reports'))return fallback(url,opt)
     calls.push(opt.method)
     await gate
     return Response.json({status:'PENDING',reportId})
   }
   const version={accountId:'fixture',accountVersion:'v1',compute:()=>''}
   const checkpoint={accountId:'fixture',accountVersion:changed?'v2':'v1',scope:'worker',singleUse:true,save:async id=>saved.push(id),clear:async()=>{}}
   const reads=[readSearchReport(creds,request,period,undefined,undefined,version),
     readSearchReport(creds,request,period,async()=>assert.fail(),checkpoint)]
   await new Promise(resolve=>setImmediate(resolve))
   release()
   const data=await Promise.all(reads)
   assert.deepEqual(calls,changed?['POST','POST']:['POST'])
   assert.deepEqual(saved,[reportId])
   assert.ok(data.every(r=>r.status==='pending'&&!JSON.stringify(r).includes(reportId)))
 }
})
test('failed worker creation releases waiting reader and throttle does not fabricate a checkpoint',async()=>{
 for(const status of [503,429]){
   const {readSearchReport}=load('live-report')
   const fallback=mock(complete,[])
   let posts=0
   const request=async(url,opt)=>{
     if(!String(url).endsWith('/reporting/reports'))return fallback(url,opt)
     posts++
     await new Promise(resolve=>setImmediate(resolve))
     return new Response('',{status,headers:{'retry-after':'180'}})
   }
   const version={accountId:'a',accountVersion:'v',compute:()=>''}
   const worker={...version,scope:'worker',singleUse:true,save:async()=>assert.fail(),clear:async()=>assert.fail()}
   const pair=await Promise.allSettled([
     readSearchReport(creds,request,period,async()=>assert.fail(),worker),
     readSearchReport(creds,request,period,undefined,undefined,version)])
   assert.equal(posts,1)
   for(const r of pair){
     if(status===503)assert.equal(r.status,'rejected')
     else{
       assert.equal(r.value.state,'throttled')
       assert.ok(r.value.retrySeconds>=179)
     }
   }
   if(status===503){
     const calls=[]
     await readSearchReport(creds,mock(complete,calls),period,undefined,undefined,version)
     assert.ok(calls.includes('/reporting/reports'))
   }
 }
})
test('separate route modules share in-flight creation only, never a signed download or scoped results',async()=>{
 const live=load('live-report'),worker=load('live-report')
 const version={accountId:'route-account',accountVersion:'rev',compute:()=>''}
 const checkpoint={...version,scope:'worker',singleUse:true,save:async id=>saved.push(id),clear:async()=>{}}
 const saved=[],fallback=mock(complete,[])
 let posts=0,logins=0
 const request=async(url,opt)=>{
   if(String(url).endsWith('/token'))logins++
   if(!String(url).endsWith('/reporting/reports'))return fallback(url,opt)
   posts++
   await new Promise(resolve=>setImmediate(resolve))
   return Response.json({status:'PROCESSING',reportId})
 }
 const responses=await Promise.all([
   live.readSearchReport(creds,request,period,undefined,undefined,version),
   worker.readSearchReport(creds,request,period,async()=>assert.fail(),checkpoint)])
 assert.equal(logins,2)
 assert.equal(posts,1)
 assert.deepEqual(saved,[reportId])
 assert.ok(responses.every(r=>r.state==='processing'&&!JSON.stringify(r).includes(reportId)))
 await worker.readSearchReport(creds,request,period,async()=>assert.fail(),checkpoint)
 assert.equal(posts,2)
})
test('duplicate response and pending metadata must identify one consistent report before saving',async()=>{
 const another='22222222-2222-2222-2222-222222222222'
 for(const [status,payload] of [
   [425,{detail:'duplicate '+reportId+' '+another}],
   [425,{detail:'duplicate '+reportId+'0'}],
   [425,{detail:'duplicate '+reportId,reportId:another}],
   [425,{detail:'duplicate '+reportId,startDate:'2000-01-01'}],
   [425,{detail:'duplicate '+reportId,configuration:{filters:[{field:'campaignId'}]}}],
   [200,{reportId,status:'PENDING',configuration:{groupBy:['campaign']}}],
   [200,{reportId,status:'PROCESSING',configuration:{columns:['sales14d','cost']}}],
   [200,{reportId:[reportId],status:'PENDING'}],
   [200,{reportId,status:'PENDING',endDate:'2000-01-01'}],
   [200,{reportId,status:'PROCESSING',configuration:{reportTypeId:'spCampaigns'}}]
 ]){
   const lib=load('live-report'),fallback=mock(complete,[]),saved=[]
   const request=(url,opt)=>String(url).endsWith('/reporting/reports')?Response.json(payload,{status}):fallback(url,opt)
   await assert.rejects(lib.readSearchReport(creds,request,period,undefined,
     {scope:'isolated',save:async id=>saved.push(id),clear:async()=>{}}),/编号|日期/)
   assert.deepEqual(saved,[])
 }
})
test('unparsed or incomplete keyword pages prevent exact match review',async()=>{
 for(const keywords of [[{}],[]]){
  const lib=load('live-report'),base=mock(complete,[])
  const request=async(url,options)=>String(url).endsWith('/sp/keywords/list')?
    Response.json({keywords,totalResults:1}):base(url,options)
  const result=await lib.readSearchReport(creds,request,period,undefined,{scope:'partial',resumeId:reportId,save:async()=>{},clear:async()=>{}})
  assert.equal(result.configurationComplete,false)
  assert.match(result.checked[0],/未读完/)
 }
})
test('worker cache is isolated by account, grant version, single-use claim and rolling window',async()=>{
 const lib=load('live-report'),calls=[]
 const read=(accountId,accountVersion,singleUse=false,window=period)=>lib.readSearchReport(creds,mock(complete,calls),window,async()=>{},
   {accountId,accountVersion,singleUse,scope:'shared',resumeId:reportId,save:async()=>{},clear:async()=>{}})
 assert.equal((await read('one','v1')).cachedResult,false)
 assert.equal((await read('one','v1')).cachedResult,true)
 assert.equal((await read('two','v1')).cachedResult,false)
 assert.equal((await read('two','v2')).cachedResult,false)
 assert.equal((await read('two','v2',true)).cachedResult,false)
 await assert.rejects(read('two','v2',false,{startDate:'2026-12-10',endDate:'2026-12-16'}),/日期/)
 assert.equal(calls.filter(path=>path.endsWith(reportId)).length,5)
 assert.equal(calls.filter(path=>path==='/test').length,4)
})
test('filtered or differently grouped search reports cannot be archived',async()=>{
 for(const patch of [{filters:[{field:'campaignId'}]},{groupBy:['campaign']},{groupBy:['searchTerm','campaign']},{adProduct:'SPONSORED_BRANDS'},{format:'CSV'}]){
  const lib=load('live-report'),calls=[]
  const request=mock({...complete,configuration:{...complete.configuration,...patch}},calls)
  await assert.rejects(lib.readSearchReport(creds,request,period,async()=>assert.fail(),
    {scope:'worker',resumeId:reportId,save:async()=>{},clear:async()=>{}}),/类型/)
  assert.equal(calls.length,1)
 }
})
test('matching metadata permits reordered columns and empty filters when resuming a duplicate',async()=>{
 const lib=load('live-report'),saved=[]
 const request=async(url,opt)=>{
   if(!String(url).endsWith('/reporting/reports'))return mock(complete,[])(url,opt)
   assert.equal(opt.method,'POST')
   assert.equal(JSON.parse(opt.body).name,'Trade ERP US SP Search Term 2026-12-09 to 2026-12-15')
   const config=JSON.parse(opt.body).configuration
   return Response.json({detail:'duplicate '+reportId,configuration:{...config,filters:[],columns:config.columns.reverse()}},{status:425})
 }
 const result=await lib.readSearchReport(creds,request,period,undefined,{scope:'ordered',save:async id=>saved.push(id),clear:async()=>{}})
 assert.equal(result.status,'pending')
 assert.deepEqual(saved,[reportId])
})
test('overlapping Pacific windows coalesce per period and keep worker report IDs separate',async()=>{
 const {readSearchReport,reportWindow}=load('live-report')
 const day=new Date('2026-12-24T08:00:00Z')
 const windows=[reportWindow(day,true),reportWindow(day)]
 const ids=[reportId,'22222222-2222-2222-2222-222222222222']
 const owner={accountId:'fixture',accountVersion:'v1'}
 const calls=[],saved=[],fallback=mock(complete,[])
 const request=async(url,opt)=>{
   if(!String(url).endsWith('/reporting/reports'))return fallback(url,opt)
   const {startDate,endDate}=JSON.parse(opt.body)
   const index=windows.findIndex(w=>w.startDate===startDate&&w.endDate===endDate)
   assert.ok(index>=0)
   calls.push(index)
   await new Promise(resolve=>setImmediate(resolve))
   return Response.json({startDate,endDate,status:'PENDING',reportId:ids[index]})
 }
 await Promise.all(windows.flatMap((window,index)=>[
   readSearchReport(creds,request,window,undefined,undefined,{...owner,compute:()=>''}),
   readSearchReport(creds,request,window,async()=>assert.fail(),{...owner,scope:'worker',singleUse:true,
     save:async id=>{saved[index]=id},clear:async()=>assert.fail()})
 ]))
 assert.deepEqual(calls.sort(),[0,1])
 assert.deepEqual(saved,ids)
})
test('today and yesterday match a single Pacific order day across both DST transitions',()=>{
 const {pacificDay,pacificOrderWindow}=load('live-report')
 for(const [date,hours] of [['2026-03-08',23],['2026-11-01',25]]){
   const day=pacificDay(new Date(date+'T15:00:00Z'))
   assert.deepEqual(day,{startDate:date,endDate:date})
   const {orderedAt}=pacificOrderWindow(day)
   assert.equal(orderedAt.lt-orderedAt.gte,hours*3600000)
   assert.deepEqual(pacificDay(orderedAt.lt,true),day)
 }
})

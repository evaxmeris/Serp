const {test}=require('node:test'),assert=require('node:assert/strict'),ts=require('typescript')
const api={}
new Function('exports','require',ts.transpileModule(require('fs').readFileSync('src/lib/ads/report-v1.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText)(api,require)
const a={advertiserAccountId:'amzn1.ads-account.g.fixture',alternateIds:[{countryCode:'US',profileId:'42'},{countryCode:'CA',profileId:'43'}]}
const page={advertiserAccounts:[a]}
test('rejects incomplete, ambiguous or wrong country mapping',()=>{
 for(const p of [{...page,nextToken:'more'},{advertiserAccounts:[a,a]}])assert.throws(()=>api.usAdvertiser(p,'42'))
 assert.throws(()=>api.usAdvertiser(page,'43'))
})
test('single US day and SP only',()=>{
 const q=api.searchRequest(page,'42','2026-12-23')
 assert.equal(q.accessRequestedAccounts[0].advertiserAccountId,a.advertiserAccountId)
 assert.deepEqual(q.reports[0].query.filter.and.filters.map(f=>[f.on.field,...f.on.values]),[['campaign.country','US'],['adProduct.value','SPONSORED_PRODUCTS']])
 assert.throws(()=>api.searchRequest(page,'42','2026-02-30'))
})
test('required budget currency and partial success checks',()=>{
 assert.ok(api.searchRequest(page,'42','2026-12-23').reports[0].query.fields.includes('budgetCurrency.value'))
 const success=[{index:0,report:{reportId:'one',status:'PENDING'}}]
 assert.throws(()=>api.checkedReport({success,error:[{}]}))
 assert.throws(()=>api.checkedReport({success},'other'))
 assert.equal(api.checkedReport({success,error:null}).status,'PENDING')
})
test('resume never creates on mismatch',async()=>{
 const paths=[]
 await assert.rejects(api.requestV1(async path=>{paths.push(path);return {success:[]}},page,'42','2026-12-23','one'))
 assert.deepEqual(paths,['retrieve/reports'])
})
test('scope validation allows reordered dates and rejects widened or altered reports',()=>{
 const body=api.searchRequest(page,'42','2026-12-23')
 const good={...body.reports[0],linkedAccounts:body.accessRequestedAccounts}
 good.periods=[{datePeriod:{endDate:'2026-12-23',startDate:'2026-12-23'}}]
 assert.equal(api.verifyScope(good,body),good)
 for(const mutate of [r=>r.linkedAccounts.push({}),r=>r.periods[0].datePeriod.startDate='2026-12-22',
  r=>r.query.fields.pop(),r=>r.query.filter.and.filters[0].on.values.push('CA'),
  r=>r.query.filter.and.filters[1].on.not=true,r=>r.format='JSON']){
    const copy=structuredClone(good)
    mutate(copy)
    assert.throws(()=>api.verifyScope(copy,body))
 }
})
test('single-day CSV preserves exact IDs, commas and validates each market, date and metric',()=>{
 const fields=api.searchRequest(page,'42','2026-12-23').reports[0].query.fields
 const line='2026-12-23/2026-12-23,99999999999999999,US,test,42,group,USD,Sponsored Products,"a,b",100,3,1.2,1,20'
 const parse=s=>api.parseDayCsv(fields.join(',')+'\n'+s+'\n','2026-12-23',fields)
 const [row]=parse(line)
 assert.equal(row.campaignId,'99999999999999999')
 assert.equal(row.searchTerm,'a,b')
 assert.equal(row.cost,1.2)
 for(const bad of [line.replace(',US,',',CA,'),line.replace('USD','EUR'),line.replace('12-23','12-22'),line.replace('1.2','-5'),line.replace('Products','Brands')])assert.throws(()=>parse(bad))
})
test('immediate completed response cannot bypass scope checks',async()=>{
 const post=async()=>({success:[{index:0,report:{reportId:'one',status:'COMPLETED'}}]})
 await assert.rejects(api.requestV1(post,page,'42','2026-12-23'),/报告账户/)
})
test('daily content reconciliation ignores row order, isolates account and day, rejects overlapping parts',()=>{
 const first={campaignId:'1',adGroupId:'2',campaignName:'a',adGroupName:'b',searchTerm:'term',impressions:50,clicks:2,cost:1,purchases7d:1,sales7d:2}
 const second={...first,adGroupId:'3'}
 const baseline=api.daySnapshot('scope',[first,second])
 const compare=(rows,scope='scope')=>api.daySnapshot(scope,rows,baseline.digest)
 assert.equal(compare([second,first]).digest,baseline.digest)
 assert.match(compare([second,first]).comparison,/一致/)
 assert.notEqual(compare([second,first],'other').digest,baseline.digest)
 assert.match(compare([second,{...first,cost:1.000001}]).comparison,/有变化/)
 assert.throws(()=>compare([first,{...first,cost:2}]),/重复/)
 assert.throws(()=>compare([first,first]),/重复/)
 assert.throws(()=>compare([{...first,adGroupId:''}]),/归属/)
 assert.doesNotThrow(()=>compare([first,{...first,searchTerm:'TERM'}]))
})
test('day cursor compares refresh after pending without storing raw terms or extending reuse',async t=>{
 const fs=require('node:fs/promises'),dir=await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(),'day-check-'))
 t.after(()=>fs.rm(dir,{recursive:true,force:true}))
 const daily={}
 const fields=api.searchRequest(page,'42','2026-12-23').reports[0].query.fields
 let spend='1',pending=false,creates=0,creationDateTime
 const calls=[]
 let sessions=0
 class AdsReadError extends Error{}
 const modules={
  'node:os':{tmpdir:()=>dir},
  './live-read':{AdsReadError,usSession:async()=>{sessions++;return {base:'https://fixture.invalid',headers:{}}},promotedProducts:async()=>new Map()},
  './report-v1':{...api,requestV1:async(post,p,profile,day,prior)=>{
    calls.push(prior)
    return {creationDateTime,reportId:prior||'job-'+(++creates),status:pending?'PENDING':'COMPLETED',query:{fields},completedReportParts:[{url:'https://fixture.invalid/part'}]}
  }},
  './live-report':{downloadPart:async()=>Buffer.from(fields.join(',')+'\n2026-12-23/2026-12-23,1,US,test,2,group,USD,Sponsored Products,private-term,100,3,'+spend+',1,20'),
    summarizeSearchRows:()=>({sources:[],items:[],checked:[]})}
 }
 const source=require('fs').readFileSync('src/lib/ads/day-report.ts','utf8')
 new Function('exports','require','fetch',ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText)(daily,k=>modules[k]||require(k),async()=>({ok:true,json:async()=>page}))
 const read=capture=>daily.dailyReport({externalId:'42',clientId:'fixture'},'2026-12-23','account','version',capture)
 const copies=[]
 const [a,b,denied]=await Promise.all([read(),read(async material=>{copies.push(material);material.rows[0].cost=99}),
   assert.rejects(read(async material=>{assert.equal(material.rows[0].cost,1);throw Error('revoked')}),/revoked/)])
 assert.equal(copies.length,1)
 assert.equal(copies[0].digest,a.dayDigest)
 assert.equal(copies[0].report,'job-1')
 assert.ok(!JSON.stringify(a).includes('private-term'))
 assert.ok(!('material' in b))
 assert.equal(a.dayDigest,b.dayDigest)
 assert.equal(creates,1)
 assert.match((await read()).checked.join(''),/一致/)
 const root=dir+'/trade-erp-v1-'+process.getuid(),file=root+'/'+(await fs.readdir(root))[0]
 const content=await fs.readFile(file,'utf8')
 assert.ok(!content.includes('private-term'))
 const before=sessions
 for(const invalid of ['', 'null', 'false','{private-fixture',JSON.stringify({...JSON.parse(content),digest:123}),JSON.stringify({...JSON.parse(content),completed:'1'})]){
   await fs.writeFile(file,invalid)
   await assert.rejects(read(),e=>e instanceof AdsReadError&&/^报表断点/.test(e.message)&&!e.message.includes('private-fixture'))
 }
 assert.equal(sessions,before)
 await fs.writeFile(file,JSON.stringify({...JSON.parse(content),advertiser:'other'}))
 await assert.rejects(read(),/报表断点与当前广告账户不符/)
 assert.equal(creates,1)
 await fs.writeFile(file,JSON.stringify({...JSON.parse(content),completed:Date.now()-910000}))
 pending=true
 assert.equal((await read(async()=>assert.fail('pending capture'))).status,'pending')
 creationDateTime=new Date(Date.now()-121*60000).toISOString()
 const delayed=await read()
 assert.equal(delayed.ageMinutes,121)
 assert.equal(delayed.retrySeconds,120)
 for(creationDateTime of ['invalid','2026-01-01T01:00:00',new Date(Date.now()+60000).toISOString()]){
   const result=await read()
   assert.equal(result.ageMinutes,null)
   assert.equal(result.platformReceipt.platformCreatedAt,undefined)
 }
 assert.equal(creates,2)
 spend='2';pending=false
 assert.match((await read()).checked.join(''),/有变化/)
 assert.deepEqual(calls,[undefined,'job-1',undefined,...Array(5).fill('job-2')])
 const delegated=revision=>daily.dailyReport({externalId:'42',clientId:'fixture'},'2026-12-23','account','version',async()=>{},revision)
 const [one,two]=await Promise.all([delegated('first'),delegated('second')])
 assert.equal(one.dayDigest,two.dayDigest)
 assert.equal(creates,4)
 await delegated('second')
 assert.equal(creates,4)
 assert.equal((await fs.readdir(root)).length,3)
})

test('daily 429 defers adjacent dates and delegates without a false report receipt',async t=>{
 const daily={},clock=Date.now
 let now=Date.UTC(2026,11,25,7,59),calls=0
 Date.now=()=>now
 t.after(()=>{Date.now=clock})
 const source=require('fs').readFileSync('src/lib/ads/day-report.ts','utf8')
 const fs=require('node:fs/promises'),dir=await fs.mkdtemp(require('node:path').join(require('node:os').tmpdir(),'retry-check-'))
 t.after(()=>fs.rm(dir,{recursive:true,force:true}))
 const modules={'node:os':{tmpdir:()=>dir},'./live-read':{usSession:async()=>({base:'https://fixture.invalid',headers:{}})},'./live-report':{},'./report-v1':api}
 const hints=['600',new Date(now+720000).toUTCString(),'9'.repeat(400)]
 const restart=()=>new Function('exports','require','fetch',ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText)(daily,k=>modules[k]||require(k),async()=>new Response(null,{status:429,headers:{'Retry-After':hints[calls++]}}))
 restart()
 const read=(day,profile='42',grant)=>daily.dailyReport({clientId:'fixture',externalId:profile},day,'a','version',async()=>assert.fail(),grant)
 const first=await read('2026-12-24')
 assert.equal(first.state,'throttled')
 assert.equal(first.retrySeconds,600)
 assert.equal(first.platformReceipt,undefined)
 now+=90000
 restart()
 const next=await read('2026-12-25','42','delegated')
 assert.equal(next.startDate,'2026-12-25')
 assert.equal(next.retrySeconds,510)
 assert.equal(calls,1)
 assert.equal((await read('2026-12-25','43')).retrySeconds,630)
 now+=510000
 assert.equal((await read('2026-12-25')).retrySeconds,60)
 assert.equal(calls,3)
 const root=require('node:path').join(dir,'trade-erp-v1-'+process.getuid())
 const bucket=require('node:crypto').createHash('sha256').update(JSON.stringify(['fixture','42'])).digest('hex')
 const prefix='wait-'+bucket+'-'
 const entries=(await fs.readdir(root)).filter(name=>name.startsWith(prefix))
 assert.deepEqual(entries,[prefix+(now+60000)])
 const marker=await fs.stat(root+'/'+entries[0])
 assert.equal(marker.size,0)
 assert.equal(marker.mode&0o077,0)
 // Another process received a longer delay. Never choose the shorter one.
 await fs.writeFile(root+'/'+prefix+(now+240000),'',{mode:0o600})
 restart()
 assert.equal((await read('2026-12-25')).retrySeconds,240)
 now+=61000
 assert.equal((await read('2026-12-25')).retrySeconds,179)
 assert.equal((await fs.readdir(root)).filter(name=>name.startsWith(prefix)).length,1)
 assert.equal(calls,3)
})

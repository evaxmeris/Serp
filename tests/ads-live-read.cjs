const test=require('node:test'),assert=require('node:assert/strict')
const ts=require('typescript')
const js=ts.transpileModule(require('fs').readFileSync('src/lib/ads/live-read.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
const lib={}
new Function('exports','require',js)(lib,require)
const input={clientId:'mock-id',clientSecret:'mock-secret',refreshToken:'mock-refresh',externalId:'9007199254740993'}
function fixture(country,seen){
  return async(url,opt)=>{
    seen.push(url)
    assert.equal(opt.redirect,'error')
    if(url==='https://api.amazon.com/auth/o2/token')return Response.json({access_token:'mock-access'})
    assert.equal(opt.headers.Authorization,'Bearer mock-access')
    if(url==='https://advertising-api.amazon.com/v2/profiles')
      return new Response('[{"profileId":9007199254740993,"countryCode":"'+country+'","currencyCode":"USD","accountInfo":{"marketplaceStringId":"ATVPDKIKX0DER"}}]')
    assert.equal(opt.headers['Amazon-Advertising-API-Scope'],input.externalId)
    assert.match(url,/^https:\/\/advertising-api\.amazon\.com\/sp\/(campaigns|adGroups|keywords|targets)\/list$/)
    if(url.includes('keywords'))return new Response('',{status:429})
    return Response.json({campaigns:[{state:'ENABLED',name:'fixture',budget:{budget:12,budgetType:'DAILY'},private:'mock-secret'}],adGroups:[],targetingClauses:[]})
  }
}
test('wrong country stops all advertising reads',async()=>{
  const seen=[]
  await assert.rejects(lib.readUSAds(input,fixture('CA',seen)))
  assert.equal(seen.length,2)
})
test('read only endpoints, no secret fields, throttled metrics stay unavailable',async()=>{
  const seen=[]
  const r=await lib.readUSAds(input,fixture('US',seen))
  assert.equal(seen.length,6)
  assert.equal(r.campaigns[0].budget,12)
  assert.equal(r.metrics[2].total,null)
  assert.equal(r.metrics[2].status,429)
  assert.doesNotMatch(JSON.stringify(r),/mock-|900719925/)
})
test('keyword configuration preserves long identifiers and stops a repeated cursor',async()=>{
  const session=await lib.usSession(input,fixture('US',[]))
  let count=0
  const index=await lib.keywordIndex(session,input.externalId,async(url,opt)=>{
    assert.equal(url,session.base+'/sp/keywords/list')
    count++
    assert.equal(JSON.parse(opt.body).nextToken,count===1?undefined:'cursor')
    return new Response('{"keywords":[{"campaignId":9007199254740993,"adGroupId":"100","state":"PAUSED","matchType":"PHRASE","keywordText":" Demo "}],"nextToken":"cursor"}')
  })
  assert.equal(count,2)
  assert.equal(index.more,true)
  assert.deepEqual([...index.index.get('9007199254740993:100:demo')],['词组暂停'])
  await assert.rejects(lib.keywordIndex(session,input.externalId,async()=>new Response('',{status:429})))
})
test('preserve exact campaign ID and invalidate duplicate or malformed IDs',async()=>{
 const read=fixture('US',[])
 const data=await lib.readUSAds(input,(url,opt)=>url.includes('/campaigns/')?
   new Response('{"campaigns":[{"campaignId":1234567890123456789},{"campaignId":"invalid"}]}'):read(url,opt))
 assert.deepEqual(data.campaigns.map(r=>r.campaignId),['1234567890123456789',null])
})
test('campaign pages use server cursors only, never expose tokens or partial error rows',async()=>{
 const other=fixture('US',[])
 const run=async(mode)=>{
   let calls=0
   const result=await lib.readUSAds(input,(url,opt)=>{
     if(!url.includes('/campaigns/'))return other(url,opt)
     const body=JSON.parse(opt.body)
     assert.equal(body.nextToken,calls?'private-'+calls:undefined)
     calls++
     if(mode==='throttle'&&calls===2)return new Response('',{status:429})
     const nextToken=mode==='loop'?'private-1':mode==='limit'||calls===1?'private-'+calls:undefined
     return Response.json({campaigns:[{campaignId:mode==='duplicate'?'1':String(calls),name:'item'}],nextToken,
       totalResults:mode==='limit'?21:mode==='drift'&&calls===2?3:mode==='missing'?4:2})
   })
   assert.doesNotMatch(JSON.stringify(result),/private-/)
   return result
 }
 const complete=await run('complete')
 assert.deepEqual(complete.campaigns.map(r=>r.campaignId),['1','2'])
 assert.deepEqual(complete.metrics[0],{status:200,total:2,more:false,loaded:2})
 assert.deepEqual((await run('limit')).metrics[0],{status:200,total:21,more:true,loaded:20})
 const throttled=await run('throttle')
 assert.equal(throttled.metrics[0].status,429)
 assert.equal(throttled.campaigns.length,0)
 for(const mode of ['loop','drift','missing','duplicate'])await assert.rejects(run(mode),lib.AdsReadError)
})
test('ad groups join by exact ID across pages without leaking unrelated fields',async()=>{
 const other=fixture('US',[])
 const run=duplicate=>lib.readUSAds(input,(url,opt)=>{
   if(url.includes('/campaigns/'))return new Response('{"campaigns":[{"campaignId":1234567890123456789}]}')
   if(!url.includes('/adGroups/'))return other(url,opt)
   if(!JSON.parse(opt.body).nextToken)return new Response('{"adGroups":[{"campaignId":1234567890123456789,"adGroupId":9876543210987654321,"name":"same","state":"PAUSED","defaultBid":1.25,"private":"secret"}],"nextToken":"next"}')
   return Response.json({adGroups:[{campaignId:'5',adGroupId:duplicate?'9876543210987654321':'8',name:'same'}]})
 })
 const data=await run(false)
 assert.equal(data.unlinkedGroups,1)
 assert.equal(data.missingParents,1)
 assert.deepEqual(data.campaigns[0].groups,[{ref:lib.groupReference(input.externalId,'1234567890123456789','9876543210987654321'),id:'9876543210987654321',name:'same',state:'暂停',bid:1.25}])
 await assert.rejects(run(true),/广告组编号重复/)
})
test('detached groups only trust requested archived parents, never fold into active budgets',async()=>{
 const other=fixture('US',[])
 for(const mode of ['archived','empty','throttle','wrong']){
   let lookup
   const result=await lib.readUSAds(input,(url,opt)=>{
     if(url.includes('/adGroups/'))return Response.json({adGroups:[1,2].map(n=>({campaignId:'7',adGroupId:String(n)}))})
     if(!url.includes('/campaigns/'))return other(url,opt)
     const body=JSON.parse(opt.body)
     if(!body.campaignIdFilter)return Response.json({campaigns:[{campaignId:'3'}]})
     lookup=body
     if(mode==='throttle')return new Response('',{status:429})
     return Response.json({campaigns:mode==='empty'?[]:[{campaignId:mode==='wrong'?'8':'7',state:'ARCHIVED'}]})
   })
   assert.deepEqual(lookup.campaignIdFilter.include,['7'])
   assert.deepEqual(lookup.stateFilter.include,['ARCHIVED'])
   assert.equal(result.campaigns.length,1)
   assert.equal(result.detached.length,2)
   assert(result.detached.every(g=>g.checked===['archived','empty'].includes(mode)&&g.archived===(mode==='archived')))
 }
})
test('keyword pagination requires both campaign and group and strips all unselected fields',async()=>{
 const other=fixture('US',[])
 const run=duplicate=>lib.readUSAds(input,(url,opt)=>{
   if(url.includes('/campaigns/'))return Response.json({campaigns:[{campaignId:'1'},{campaignId:'2'}]})
   if(url.includes('/adGroups/'))return Response.json({adGroups:[{campaignId:'1',adGroupId:'3'}]})
   if(!url.includes('/keywords/'))return other(url,opt)
   if(!JSON.parse(opt.body).nextToken)return new Response('{"keywords":[{"keywordId":1234567890123456789,"campaignId":"1","adGroupId":"3","keywordText":"demo","bid":1.25,"state":"PAUSED","matchType":"EXACT","private":"secret"}],"nextToken":"next"}')
   return Response.json({keywords:[{keywordId:duplicate?'1234567890123456789':'9',campaignId:'2',adGroupId:'3',keywordText:'wrong'}]})
 })
 const result=await run(false)
 assert.equal(result.metrics[2].loaded,2)
 assert.deepEqual(result.linkedKeywords,[{id:'1234567890123456789',parentState:'上级状态未知',group:'3',campaign:'1',text:'demo',bid:1.25,state:'暂停',match:'精准'}])
 await assert.rejects(run(true),/关键词编号重复/)
})
test('orphan keyword counts require matching parent and group and do not expose terms',async()=>{
 const other=fixture('US',[])
 const data=await lib.readUSAds(input,(url,opt)=>{
   if(url.includes('/campaigns/'))return Response.json({campaigns:JSON.parse(opt.body).campaignIdFilter?[]:[{campaignId:'1'}]})
   if(url.includes('/adGroups/'))return Response.json({adGroups:[{campaignId:'7',adGroupId:'8'}]})
   if(url.includes('/keywords/'))return Response.json({keywords:[['7','8'],['6','8'],['1','8'],['1','9'],['1',null]].map(([campaignId,adGroupId],i)=>({campaignId,adGroupId,keywordId:String(i+1),keywordText:'private example'}))})
   return other(url,opt)
 })
 assert.deepEqual(data.keywordIssues,{missingCampaign:2,missingGroup:1,conflict:1,invalid:1})
 assert.equal(data.detached[0].keywordCount,1)
 assert.doesNotMatch(JSON.stringify(data),/private example/)
})
test('target pages preserve IDs and exclude mismatched groups and private fields',async()=>{
 const other=fixture('US',[])
 const run=duplicate=>lib.readUSAds(input,(url,opt)=>{
   if(url.includes('/campaigns/'))return Response.json({campaigns:[{campaignId:'1'},{campaignId:'2'}]})
   if(url.includes('/adGroups/'))return Response.json({adGroups:[{campaignId:'1',adGroupId:'3'}]})
   if(!url.includes('/targets/'))return other(url,opt)
   if(!JSON.parse(opt.body).nextToken)return new Response('{"targetingClauses":[{"targetId":1234567890123456789,"campaignId":"1","adGroupId":"3","expressionType":"MANUAL","expression":[{"type":"ASIN_SAME_AS","value":"DEMO","private":"secret"}],"state":"ENABLED"}],"nextToken":"next"}')
   return Response.json({targetingClauses:[{targetId:duplicate?'1234567890123456789':'9',campaignId:'2',adGroupId:'3',expression:[{type:'QUERY_BROAD_REL_MATCHES'}]}]})
 })
 const result=await run(false)
 assert.equal(result.metrics[3].loaded,2)
 assert.equal(result.targetIssues.conflict,1)
 assert.deepEqual(result.linkedTargets,[{id:'1234567890123456789',parentState:'上级状态未知',campaign:'1',group:'3',kind:'手动',state:'启用',bid:null,expression:'ASIN_SAME_AS = DEMO'}])
 await assert.rejects(run(true),/定向编号重复/)
})
test('both child lists inherit campaign and group pauses by ID',async()=>{
 const other=fixture('US',[])
 const ids=['1','2','3']
 const data=await lib.readUSAds(input,(url,opt)=>{
   if(url.includes('/campaigns/'))return Response.json({campaigns:ids.map(id=>({campaignId:id,state:id==='1'?'PAUSED':'ENABLED'}))})
   const rows=ids.map(id=>({campaignId:id,adGroupId:id,keywordId:id,targetId:id,keywordText:'same',expression:[{type:'ASIN_SAME_AS'}],state:'ENABLED'}))
   if(url.includes('/adGroups/'))return Response.json({adGroups:rows.map(r=>({...r,state:r.campaignId==='2'?'PAUSED':'ENABLED'}))})
   if(url.includes('/keywords/'))return Response.json({keywords:rows})
   if(url.includes('/targets/'))return Response.json({targetingClauses:rows})
   return other(url,opt)
 })
 for(const list of [data.linkedKeywords,data.linkedTargets])
   assert.deepEqual(list.map(r=>r.parentState),['活动暂停','广告组暂停','上级启用'])
})
test('product ads follow scoped pages and reject partial or duplicated mappings',async()=>{
 const s={base:'https://advertising-api.amazon.com',headers:{}}
 const ad={adId:'1',campaignId:'123',adGroupId:'4',state:'ENABLED',sku:'a',asin:'B000000001'}
 const run=other=>lib.promotedProducts(s,'42',async(url,o)=>{
  assert.equal(o.headers['Amazon-Advertising-API-Scope'],'42')
  assert.equal(new URL(url).pathname,'/sp/productAds/list')
  return Response.json(JSON.parse(o.body).nextToken?{productAds:other,totalResults:2}:{productAds:[ad],totalResults:2,nextToken:'more'})
 })
 const result=await run([{...ad,adId:'2',campaignId:'124',state:'PAUSED'}])
 assert.equal(result.size,2)
 assert.equal(result.get(lib.groupReference('42','123','4'))[0].sku,'a')
 assert.equal(result.get(lib.groupReference('43','123','4')),undefined)
 await assert.rejects(run([ad]))
 await assert.rejects(run([]))
})

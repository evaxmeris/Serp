// Called only by scripts/test-ads-prisma.sh with a disposable local database.
const {strict:assert}=require('node:assert')
const ts=require('typescript'), fs=require('node:fs'), path=require('node:path')
const {NextRequest}=require('next/server')
const url=new URL(process.env.ADS_ISOLATED_URL)
assert.equal(url.hostname,'127.0.0.1')
assert.equal(url.pathname,'/ads_keyword_fixture')
assert.equal(url.search,'')
const {PrismaClient}=require(process.env.ADS_FIXTURE_CLIENT)
const db=new PrismaClient({datasourceUrl:url.href})
const injected={
  '@/lib/prisma':{prisma:db},
  '@/lib/auth-unified':{getUserFromRequest:async()=>({id:'fixture'})},
  '@/lib/permissions':{hasPermission:async()=>true},
  '@/lib/ads/bid-market':{currentAdsEditor:async()=>true},
}
function load(file){
  if(injected[file]) return injected[file]
  if(!file.startsWith('@/'))return require(file)
  const src=fs.readFileSync(path.join('src',file.slice(2)+'.ts'),'utf8')
  const code=ts.transpileModule(src,{compilerOptions:{esModuleInterop:true,module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText
  const exports={}
  new Function('exports','require',code)(exports,name=>load(name.startsWith('.')?path.posix.join(path.posix.dirname(file),name):name))
  return exports
}
// An independent connection avoids reusing the blocker's statistics snapshot.
async function waitForShare(pid){
  const stop=Date.now()+4000
  while(Date.now()<stop){
    const waits=await db.$queryRawUnsafe("SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid)) AND query LIKE '%platform_accounts%' AND query LIKE '%FOR SHARE%'",pid)
    if(waits.length)return
    await new Promise(resolve=>setTimeout(resolve,15))
  }
  assert.fail('Expected shop lock was not observed')
}
async function browserDownload(response){
  const browser=await require('playwright').chromium.launch({headless:true})
  try {
    const page=await browser.newPage()
    await page.route('**/*',route=>route.abort())
    await page.setContent('<button>下载已选关键词</button>')
    const source=fs.readFileSync('src/lib/ads/bulk-download.ts','utf8')
    const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText
    await page.addScriptTag({content:'window.exports={};'+code})
    await page.evaluate(({headers,bytes})=>{
      document.querySelector('button').onclick=async()=>{
        const {file,stats}=await window.exports.readBulkResponse(new Response(new Uint8Array(bytes),{headers}))
        if(stats.bidChange===2) window.exports.downloadBulk(file,'batch')
      }
    },{headers:Object.fromEntries(response.headers),bytes:Array.from(new Uint8Array(await response.arrayBuffer()))})
    const [download]=await Promise.all([page.waitForEvent('download',{timeout:5000}),page.click('button')])
    assert.equal(download.suggestedFilename(),'ads-bulk-batch.xlsx')
    const chunks=[]
    for await(const chunk of await download.createReadStream()) chunks.push(chunk)
    return Buffer.concat(chunks)
  } finally { await browser.close() }
}
async function fixtureImport(id){
  const row=await db.adReport.findUniqueOrThrow({where:{id}})
  return db.auditLog.create({data:{userId:'fixture',action:'IMPORT',entityType:'AdReport',entityId:id,
    details:{accountId:row.adAccountId,source:'API',rowCount:row.rowCount,
      startDate:row.startDate.toISOString().slice(0,10),endDate:row.endDate.toISOString().slice(0,10)}}})
}
async function run(){
  let {PUT}=load('@/app/api/v1/ads/keywords/[id]/route')
  const save=(id="k",expectedUpdatedAt,accountVersion)=>PUT(new NextRequest("http://localhost/api/v1/ads/keywords/"+id,{
    method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({isSelected:true,expectedUpdatedAt,accountVersion})
  }),{params:{id}})
  injected['@/lib/ads/bid-market']=undefined
  await db.adMarketplace.create({data:{marketplaceId:load('@/lib/ads/bid-market').usMarketplaceId,code:'US',name:'fixture',adEndpoint:'fixture.invalid'}})
  await db.adAccount.create({data:{id:'a',marketplaceId:load('@/lib/ads/bid-market').usMarketplaceId,name:'fixture'}})
  await db.adReport.create({data:{id:'r',adAccountId:'a',uploadBatchId:'b',reportType:'TARGETING',startDate:new Date(0),endDate:new Date(1),summary:{},rawRows:[]}})
  await db.adRecommendation.create({data:{id:'batch',adReportId:'r',adAccountId:'a',version:'fixture',result:{}}})
  await db.adKeyword.create({data:{id:'k',adAccountId:'a',recommendationId:'batch',keywordText:'fixture',matchType:'EXACT',state:'ENABLED',actionReason:'fixture'}})
  // Missing audit user causes a real foreign-key violation after the keyword update.
  let failure
  const log=console.error
  console.error=(_,error)=>{failure=error?.code}
  try{assert.equal((await save()).status,500)}finally{console.error=log}
  assert.equal(failure,'P2003')
  const read=()=>db.adKeyword.findUniqueOrThrow({where:{id:'k'}})
  assert.equal((await read()).isSelected,false)
  assert.equal(await db.auditLog.count(),0)
  // From this point only login and the cached permission are simulated.
  injected['@/lib/ads/bid-market']=undefined
  PUT=load('@/app/api/v1/ads/keywords/[id]/route').PUT
  await db.user.create({data:{id:'fixture',email:'fixture@example.invalid',isApproved:true}})
  assert.equal((await save()).status,403)
  await db.role.create({data:{id:'editor',name:'editor',displayName:'fixture'}})
  await db.permission.create({data:{id:'edit',code:'ads:edit',module:'ads',name:'edit',displayName:'fixture'}})
  await db.rolePermission.create({data:{roleId:'editor',permissionId:'edit'}})
  {
    const {replaceRolePermissions}=load('@/lib/replace-role-permissions')
    const save=(ids,snapshot)=>replaceRolePermissions(db,'editor',ids,snapshot)
    assert.equal((await save(['edit','unknown'],['edit'])).status,'invalid')
    assert.equal((await save(['edit'],[])).status,'changed')
    const item=await db.permission.create({data:{name:'testScope',code:'ads:account:role-test',module:'ads',displayName:'fixture'}})
    let canManage=false
    injected['@/middleware/auth']={getSession:async()=>({user:{id:'fixture'}}),
      requirePermission:(_,code)=>canManage&&code==='settings:roles'?null:new Response(null,{status:403})}
    const route=load('@/app/api/roles/[id]/permissions/route')
    delete injected['@/middleware/auth']
    const params={params:Promise.resolve({id:'editor'})}
    const url='http://localhost/api/roles/editor/permissions'
    const post=expectedPermissionIds=>route.POST(new NextRequest(url,{method:'POST',body:JSON.stringify({
      permissionIds:[item.id],expectedPermissionIds
    })}),params)
    const list=async()=> (await (await route.GET(new NextRequest(url),params)).json()).data.map(p=>p.id)
    assert.equal((await post(['edit'])).status,403)
    canManage=true
    assert.equal((await post([])).status,409)
    assert.deepEqual(await list(),['edit'])
    assert.equal((await post(['edit'])).status,200)
    assert.deepEqual(await list(),[item.id])
    assert.equal((await save(['edit'],['edit'])).status,'changed')
    assert.equal((await save(['edit'],[item.id])).status,'ok')
    await db.permission.delete({where:{id:item.id}})
  }
  await db.userRole.create({data:{userId:'fixture',roleId:'editor'}})
  assert.equal((await save()).status,200)
  assert.equal((await read()).isSelected,true)
  assert.equal(await db.auditLog.count(),1)
  const {GET}=load('@/app/api/v1/ads/keywords/route')
  async function page(n){
    const url='http://localhost/api/v1/ads/keywords?recommendationId=batch&limit=50&page='+n
    const res=await GET(new NextRequest(url))
    assert.equal(res.status,200)
    return (await res.json()).data.items
  }
  await db.adKeyword.createMany({data:Array.from({length:50},(_,i)=>({
    id:'row-'+i,adAccountId:'a',recommendationId:'batch',keywordText:'fixture',
    matchType:'EXACT',state:'ENABLED',actionReason:'fixture',createdAt:new Date(1000)
  }))})
  const mask=load('@/lib/ads/mask').maskCredential
  for(let n=1;n<=4;n++) assert.equal(mask('x'.repeat(n)),'****')
  assert.equal(mask(''),'')
  const markets=()=>load('@/app/api/v1/ads/marketplaces/route').GET(new NextRequest('http://localhost/api/v1/ads/marketplaces'))
  assert.equal((await markets()).status,403)
  const accounts=()=>load('@/app/api/v1/ads/accounts/route').GET(new NextRequest('http://localhost/api/v1/ads/accounts'))
  assert.equal((await accounts()).status,403)
  const changeName=id=>load('@/app/api/v1/ads/accounts/[id]/route').PUT(
    new NextRequest('http://localhost/api/v1/ads/accounts/'+id,{
      method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({name:'sample'})
    }),{params:{id}})
  assert.equal((await changeName('a')).status,403)
  const detail=()=>load('@/app/api/v1/ads/reports/[id]/result/route').GET(
    new NextRequest('http://localhost/api/v1/ads/reports/r/result'),{params:{id:'r'}})
  const pinned=()=>load('@/app/api/v1/ads/reports/[id]/result/route').GET(
    new NextRequest('http://localhost/api/v1/ads/reports/batch/result?by=recommendation'),{params:{id:'batch'}})
  assert.equal((await pinned()).status,403)
  assert.equal((await detail()).status,403)
  const reports=()=>load('@/app/api/v1/ads/reports/route').GET(new NextRequest('http://localhost/api/v1/ads/reports'))
  assert.equal((await reports()).status,403)
  const history=(suffix='')=>load('@/app/api/v1/ads/recommendations/route').GET(new NextRequest('http://localhost/api/v1/ads/recommendations'+suffix))
  assert.equal((await history()).status,403)
  const checkScope=async(accountId)=>GET(new NextRequest(
    'http://localhost/api/v1/ads/keywords?recommendationId=batch&accountId='+accountId))
  assert.equal((await checkScope('a')).status,403)
  await db.permission.create({data:{id:'view',code:'ads:view',module:'ads',name:'view',displayName:'fixture'}})
  await db.rolePermission.create({data:{roleId:'editor',permissionId:'view'}})
  const inventory=()=>load('@/app/api/v1/ads/inventory/route').GET(new NextRequest('http://localhost/api/v1/ads/inventory'))
  assert.equal((await inventory()).status,403)
  await db.role.create({data:{id:'global',name:'super-admin',displayName:'fixture'}})
  await db.userRole.create({data:{userId:'fixture',roleId:'global'}})
  await db.platformInventorySnapshot.createMany({data:['ATVPDKIKX0DER','other'].map(marketplaceId=>({
    marketplaceId,platformCode:'amazon',sku:'sample',availableQty:30,inboundQty:20,reservedQty:8}))})
  const initialStock=await (await inventory()).json()
  assert.deepEqual(initialStock.gaps,{orders:0,stock:1})
  for(const [tag,expected] of [[{platformAccountId:'fixture'},1],[{platformAccountId:' ',ownerKey:'a'.repeat(64)},1],
      [{platformAccountId:'fixture',ownerKey:'a'.repeat(64)},0]]){
    await db.platformInventorySnapshot.updateMany({where:{sku:'sample',marketplaceId:'ATVPDKIKX0DER'},data:{fcDetail:tag}})
    const checked=await (await inventory()).json()
    assert.equal(checked.gaps.stock,expected)
    assert.equal(checked.rows[0].fcDetail,undefined)
  }
  await db.platformInventorySnapshot.updateMany({where:{sku:'sample'},data:{fcDetail:{}}})
  console.log('PASS US site ownership gaps exclude foreign marketplaces and hide raw identifiers')
  const stock=initialStock.rows
  assert.deepEqual(initialStock.sync.map(s=>s.status),['none','none'])
  const siteLog={marketplaceId:'ATVPDKIKX0DER',platformCode:'amazon',triggerType:'manual',resource:'orders'}
  await db.platformSyncLog.createMany({data:[
    {...siteLog,status:'success',startedAt:new Date(1000),completedAt:new Date(2000)},
    {...siteLog,status:'failed',startedAt:new Date(3000),errorMessage:'HTTP 403 private-log-marker'},
    {...siteLog,status:'success',marketplaceId:'other',startedAt:new Date(4000),completedAt:new Date(5000)},
    {...siteLog,status:'processing',resource:'fbaInventory',startedAt:new Date(6000)}
  ]})
  const info=(await (await inventory()).json()).sync
  assert.equal(info[0].status,'failed')
  assert.equal(info[0].lastSuccess,new Date(2000).toISOString())
  assert.match(info[0].reason,/平台授权不可用/)
  assert.equal(info[1].status,'overdue')
  assert.match(info[1].reason,/30 分钟/)
  assert.equal(info[1].lastSuccess,null)
  assert.ok(!JSON.stringify(info).includes('private-log-marker'))
  await db.platformSyncLog.deleteMany({where:{startedAt:{lte:new Date(6000)}}})
  const recent=await db.platformSyncLog.create({data:{...siteLog,resource:'fbaInventory',status:'processing'}})
  assert.equal((await (await inventory()).json()).sync[1].status,'processing')
  await db.platformSyncLog.update({where:{id:recent.id},data:{status:'success'}})
  assert.equal((await (await inventory()).json()).sync[1].status,'unknown')
  await db.platformSyncLog.delete({where:{id:recent.id}})
  console.log('PASS US order and FBA site status isolate latest failure and prior success')
  assert.equal(stock.length,1)
  assert.deepEqual(load('@/lib/ads/stock-cover').stockCover(stock[0].availableQty,5,9,0),{days:6,gap:15,risk:true,demand:45,headroom:0,projectedGap:15})
  {
    const key={platformCode:'amazon',marketplaceId:'ATVPDKIKX0DER'}
    const config=await db.platformSyncConfig.create({data:{...key,platformName:'fixture',credentials:{}}})
    let hook=async()=>{}
    injected['@/lib/sync/adapters/amazon']={amazonAdapter:{fetchInventorySnapshots:async()=>{
      await hook()
      return [{...key,sku:'sample',asin:'demo',availableQty:5,inboundQty:3,reservedQty:2,fcDetail:{private:'never-print'}}]
    }}}
    injected['@/lib/sync/adapters/amazon'].amazonAdapter.fetchUsFinanceAudit=async()=>{
      await hook()
      return ['111-2222222-3333333','111-2222222-3333333',null,'other'].map((orderId,i)=>({orderId,postedAt:Date.now()-5*86400000,seller:'never-print',balanced:i!==0,type:i?'Shipment':'Refund',status:i?'DEFERRED':'DEFERRED_RELEASED',fees:{commission:true,fba:i===1}}))
    }
    const route=load('@/app/api/v1/ads/inventory/route')
    const compare=(body={action:'compare'})=>route.POST(new NextRequest('http://localhost:3001/api/v1/ads/inventory',{
      method:'POST',headers:{origin:'http://localhost:3001',host:'localhost:3001','content-type':'application/json'},body:JSON.stringify(body)}))
    assert.equal((await compare({action:'compare',accountId:'other'})).status,400)
    const finance=await (await compare({action:'finance'})).json()
    assert.deepEqual(finance.transactions,{total:4,unbalanced:1,noOrder:1,otherReference:1})
    assert.deepEqual(finance.flow,{shipments:3,refunds:1,other:0,deferred:3,released:0,afterDeferral:1,unknown:0})
    assert.equal(finance.fees.fba,1)
    assert.deepEqual(finance.orders,{total:1,matched:0,missing:1,unverified:0,missingItems:0})
    assert.doesNotMatch(JSON.stringify(finance),/never-print|2222222/)
    assert.equal((await compare({action:'finance',seller:'other'})).status,400)
    console.log('PASS finance deduplication, missing orders and private identifier suppression')
    const diff=await (await compare()).json()
    assert.equal(diff.items.length,1)
    assert.equal(diff.coverage.catalog.noProduct,1)
    assert.equal((await compare({action:'preview',text:'invalid'})).status,400)
    const preview=await (await compare({action:'preview',text:'sample\tB000000001\tmissing'})).json()
    assert.equal(preview.preview[0].issues.length,3)
    assert.equal(diff.coverage.candidates.matched,0)
    assert.equal(diff.review.legacy,1)
    assert.equal(diff.review.unmatched,1)
    assert.equal(diff.review.digest,null)
    assert.ok(diff.review.issues.includes('同步配置尚未加密'))
    assert.equal(diff.items[0].status,'标识待核对')
    assert.equal(diff.items[0].delta,null)
    assert.doesNotMatch(JSON.stringify(diff),/never-print/)
    hook=()=>db.platformSyncConfig.update({where:{id:config.id},data:{syncIntervalMin:33}})
    assert.equal((await compare()).status,409)
    assert.equal((await compare({action:'finance'})).status,409)
    hook=()=>db.userRole.deleteMany({where:{roleId:'global'}})
    assert.equal((await compare({action:'finance'})).status,403)
    assert.equal((await compare()).status,403)
    assert.equal((await db.platformInventorySnapshot.findFirstOrThrow({where:key})).availableQty,30)
    await db.platformSyncConfig.delete({where:{id:config.id}})
    delete injected['@/lib/sync/adapters/amazon']
    console.log('PASS inventory read-only diff, identity withdrawal and configuration changes')
  }
  await db.userRole.deleteMany({where:{roleId:'global'}})
  assert.equal((await inventory()).status,403)
  await db.platformAccount.createMany({data:['a','b'].map(id=>({id,platformType:'AMAZON',platformName:'fixture',accountName:id}))})
  const up=(account,site,status)=>db.platformOrder.upsert({
    where:load('@/lib/sync/retail-scope').retailScope('amazon','same',account,site),
    create:{platformAccountId:account,platformCode:'amazon',platformType:'AMAZON',platformOrderId:'same',marketplaceId:site,status,totalAmount:1,tags:[]},
    update:{status}})
  await up('a','us','open')
  await up('a','us','paid')
  await assert.rejects(up('b','us','wrong'),e=>['P2002','P2025'].includes(e.code))
  await assert.rejects(up('a','uk','wrong'),e=>['P2002','P2025'].includes(e.code))
  assert.equal((await db.platformOrder.findFirstOrThrow()).status,'paid')
  {
    const {mapUnifiedOrderToPlatformOrderUpdate:patch}=load('@/lib/sync/mapper')
    const header={platformCode:'amazon',platformOrderId:'same',status:'SHIPPED',totalAmount:1,paidAmount:1,items:[]}
    const item={sku:'sample',platformProductId:'fixture',productName:'test',quantity:1,amount:1,unitPrice:1}
    const where={platformCode_platformOrderId:{platformCode:'amazon',platformOrderId:'same'}}
    await db.platformOrder.update({where,data:patch({...header,items:[item]},'us')})
    const after=await db.platformOrder.update({where,data:patch(header,'us')})
    assert.equal(after.items[0].sku,'sample')
    assert.deepEqual(patch({...header,platformCode:'shopify'},'us').items,[])
    const {fillMissingAmazonItems}=load('@/lib/sync/order-detail-fill')
    const target=await db.platformOrder.update({where,data:{items:[]},select:{id:true,platformOrderId:true,platformAccountId:true,updatedAt:true,marketplaceId:true}})
    const detail={...header,currency:'USD',marketplaceId:'us',status:'PENDING',items:[{...item,currency:'USD'}]}
    const fill=(patch={})=>db.$transaction(tx=>fillMissingAmazonItems(tx,{...target,verifiedSellerId:"seller-a",actorId:"fixture",...patch},detail))
    assert.equal(await fill(),false)
    await db.platformAccount.update({where:{id:'a'},data:{shopId:'us'}})
    Object.assign(target,await db.platformOrder.update({where,data:{sellerId:'us'},select:{updatedAt:true}}))
    assert.equal(await fill({verifiedSellerId:'us'}),false)
    await db.platformAccount.update({where:{id:'a'},data:{shopId:'seller-a'}})
    assert.equal(await fill(),false)
    Object.assign(target,await db.platformOrder.update({where,data:{sellerId:'seller-a'},select:{updatedAt:true}}))
    assert.equal(await fill({verifiedSellerId:'seller-b'}),false)
    await assert.rejects(fill({actorId:'missing-user'}),e=>e.code==='P2003')
    assert.equal(await fill({platformAccountId:'b'}),false)
    await assert.rejects(fill({marketplaceId:'uk'}))
    assert.deepEqual((await Promise.all([fill(),fill()])).sort(),[false,true])
    const final=await db.platformOrder.findUniqueOrThrow({where})
    assert.equal(final.status,'SHIPPED')
    assert.equal(final.items[0].sku,'sample')
    assert.equal(await fill({updatedAt:final.updatedAt}),false)
    assert.equal((await db.auditLog.deleteMany({where:{action:'FILL_ORDER_ITEMS',entityId:target.id,userId:'fixture'}})).count,1)
    await db.platformAccount.update({where:{id:'a'},data:{shopId:null}})
    await db.platformOrder.update({where,data:{sellerId:null}})
    console.log('PASS scoped concurrent item-only fill and header protection')
    console.log('PASS Amazon header-only sync preserves existing item details')
  }
  console.log('PASS scoped stock, revocation and order collision')
  assert.equal((await markets()).status,200)
  assert.equal((await checkScope('other')).status,403)
  await db.adAccount.update({where:{id:'a'},data:{isActive:false}})
  assert.equal((await checkScope('a')).status,403)
  await db.adAccount.update({where:{id:'a'},data:{isActive:true}})
  assert.equal((await checkScope('a')).status,200)
  assert.equal((await (await history()).json()).data.items.length,1)
  assert.equal((await (await reports()).json()).data.items[0].latestRecommendation.id,'batch')
  assert.equal((await detail()).status,200)
  await db.adRecommendation.create({data:{id:'later',adReportId:'r',adAccountId:'a',version:'new',result:{},createdAt:new Date(Date.now()+60000)}})
  assert.equal((await (await detail()).json()).data.recommendation.id,'later')
  assert.equal((await (await pinned()).json()).data.recommendation.id,'batch')
  await db.adRecommendation.update({where:{id:'later'},data:{params:{degraded:true},result:{account:{spend:0,sales:10,orders:1}}}})
  const row=(await (await history()).json()).data.items[0]
  assert.deepEqual(row.metrics,{spend:0,sales:10,orders:1,acos:null})
  assert.equal(row.degraded,true)
  assert.equal((await (await detail()).json()).data.degraded,true)
  console.log('PASS pinned recommendation, history metrics and limited mode')
  let changedDuringRead=false
  injected['@/lib/prisma'].prisma=db.$extends({query:{adReport:{async findFirst({args,query}){
    const result=await query(args)
    if(result&&!changedDuringRead){
      await db.adAccount.update({where:{id:'a'},data:{updatedAt:new Date(1000)}})
      changedDuringRead=true
    }
    return result
  }}}})
  try{
    const invalidated=await pinned()
    assert.equal(changedDuringRead,true)
    assert.equal(invalidated.status,403)
    assert.ok(!(await invalidated.json()).data)
  }finally{injected['@/lib/prisma'].prisma=db}
  assert.equal((await pinned()).status,200)
  console.log('PASS historical detail rejects account change during read')
  await db.adRecommendation.delete({where:{id:'later'}})
  await db.adAccount.create({data:{id:'other',platformCode:'fixture',marketplaceId:load('@/lib/ads/bid-market').usMarketplaceId,name:'other fixture'}})
  const operatorAccess=(await (await accounts()).json()).data.items[0].access
  assert.equal(operatorAccess.live,false)
  assert.equal(operatorAccess.receipts,false)
  assert.deepEqual((await (await accounts()).json()).data.items.map(a=>a.id),['a'])
  await db.adReport.update({where:{id:'r'},data:{adAccountId:'other'}})
  assert.equal((await checkScope('a')).status,403)
  assert.equal((await GET(new NextRequest('http://localhost/api/v1/ads/keywords?recommendationId=batch'))).status,403)
  assert.equal((await pinned()).status,404)
  assert.equal((await (await history()).json()).data.items.length,0)
  assert.equal((await (await reports()).json()).data.items.length,0)
  assert.equal((await save()).status,409)
  await db.adReport.update({where:{id:'r'},data:{adAccountId:'a'}})
  await db.adRecommendation.update({where:{id:'batch'},data:{adAccountId:'other'}})
  assert.equal((await detail()).status,404)
  assert.equal((await (await reports()).json()).data.items[0].latestRecommendation,null)
  await db.adRecommendation.update({where:{id:'batch'},data:{adAccountId:'a'}})
  await db.adKeyword.update({where:{id:'k'},data:{recommendationId:null}})
  assert.equal((await save()).status,404)
  assert.equal(await db.auditLog.count(),1)
  await db.adKeyword.update({where:{id:'k'},data:{recommendationId:'batch'}})
  await db.adAccount.update({where:{id:'a'},data:{platformCode:'unrelated'}})
  assert.equal((await checkScope('a')).status,403)
  await db.adAccount.update({where:{id:'a'},data:{platformCode:'amazon'}})
  const marketplaceId=load('@/lib/ads/bid-market').usMarketplaceId
  await db.adMarketplace.update({where:{marketplaceId},data:{isActive:false}})
  assert.equal((await checkScope('a')).status,403)
  assert.equal((await save()).status,404)
  assert.equal(await db.auditLog.count(),1)
  await db.adMarketplace.update({where:{marketplaceId},data:{isActive:true}})
  console.log('PASS inactive and mismatched keyword batch rejected')
  const first=await page(1),second=await page(2)
  assert.equal(first.length,50)
  assert.equal(second.length,1)
  assert.equal(new Set([...first,...second].map(r=>r.id)).size,51)
  assert.equal(second[0].id,'k')
  assert.equal(second[0].isSelected,true)
  await db.role.update({where:{id:'editor'},data:{isActive:false}})
  assert.equal((await save(first[0].id)).status,403)
  assert.equal((await checkScope('a')).status,403)
  assert.equal(await db.auditLog.count(),1)
  await db.role.update({where:{id:'editor'},data:{isActive:true}})
  await db.adKeyword.update({where:{id:first[0].id},data:{actionReason:'newer fixture',updatedAt:new Date(5000)}})
  assert.equal((await save(first[0].id,first[0].updatedAt)).status,409)
  const refreshed=(await page(1))[0]
  assert.equal(refreshed.isSelected,false)
  assert.equal(await db.auditLog.count(),1)
  assert.ok(refreshed.accountVersion)
  await db.adAccount.update({where:{id:'a'},data:{updatedAt:new Date(3210)}})
  assert.equal((await save(refreshed.id,refreshed.updatedAt,refreshed.accountVersion)).status,409)
  assert.equal(await db.auditLog.count(),1)
  const latestRow=(await page(1))[0]
  assert.equal(latestRow.isSelected,false)
  assert.equal((await save(latestRow.id,latestRow.updatedAt,latestRow.accountVersion)).status,200)
  console.log('PASS keyword edit requires current account and row versions when supplied')
  console.log('PASS stale page rejected, fresh selection saved once')
  assert.equal((await page(1))[0].isSelected,true)
  assert.equal((await page(2))[0].isSelected,true)
  assert.equal(await db.auditLog.count(),2)
  const {POST}=load('@/app/api/v1/ads/bulk-table/route')
  const download=()=>POST(new NextRequest('http://localhost/api/v1/ads/bulk-table',{
    method:'POST',body:JSON.stringify({accountId:'a',recommendationId:'batch'})
  }))
  for(const endpoint of ['api','bulk-table']){
    const sendVersion=accountVersion=>load('@/app/api/v1/ads/'+endpoint+'/route').POST(new NextRequest('http://localhost/api/v1/ads/'+endpoint,{
      method:'POST',body:JSON.stringify({accountId:'a',recommendationId:'batch',accountVersion})
    }))
    assert.equal((await sendVersion('bad')).status,400)
    assert.equal((await sendVersion(new Date(0).toISOString())).status,403)
    assert.equal(await db.auditLog.count(),2)
  }
  console.log('PASS stale account blocked before preview and bulk export')
  const ids=[first[0].id,second[0].id]
  for(const id of ids){
    await db.adKeyword.update({where:{id},data:{action:'RAISE_BID',bid:0.35,actionBid:0.4,
      amazonCampaignId:'c',adGroupId:'g',externalId:'target-'+id}})
  }
  await db.adReport.update({where:{id:'r'},data:{rawRows:[{marker:'target'}]}})
  await db.adReport.create({data:{id:'s',adAccountId:'a',uploadBatchId:'b',reportType:'SEARCH_TERM',
    startDate:new Date(0),endDate:new Date(1),summary:{},rawRows:[{marker:'search'}]}})
  const terms=(id,account)=>load('@/app/api/v1/ads/terms/route').GET(
    new NextRequest('http://localhost/api/v1/ads/terms?reportId='+id+'&accountId='+account))
  for(const query of ['a&accountId=other','a&reportId=r','a&coverage=1&coverage=0']){
    const blocked=await terms('s',query)
    assert.equal(blocked.status,400)
    assert.deepEqual(await blocked.json(),{})
  }
  console.log('PASS terms reject ambiguous archive query before reading details')
  assert.equal((await terms('r','a')).status,404)
  assert.equal((await terms('s','other')).status,404)
  assert.deepEqual(await (await terms('s','a')).json(),{source:'MANUAL_UPLOAD',items:[],excluded:1,issues:['有效行数','点击量','花费','销售额']})
  console.log('PASS term scope and missing metrics')
  const pairedRaw=idx=>load('@/app/api/v1/ads/reports/[id]/result/route').GET(
    new NextRequest('http://localhost/api/v1/ads/reports/s/result?rawRow='+idx),{params:{id:'s'}})
  assert.equal((await pairedRaw(0)).status,404)
  await db.adKeyword.create({data:{id:'paired',adAccountId:'a',recommendationId:'batch',reportId:'s',
    rawRowIndex:0,source:'NEGATE',keywordText:'sample',matchType:'EXACT',state:'ENABLED',actionReason:'fixture'}})
  assert.equal((await (await pairedRaw(0)).json()).data.row.marker,'search')
  assert.equal((await pairedRaw(1)).status,404)
  await db.adReport.update({where:{id:'s'},data:{source:'API'}})
  assert.equal((await pairedRaw(0)).status,404)
  await db.adReport.update({where:{id:'s'},data:{source:'MANUAL_UPLOAD'}})
  console.log('PASS paired manual drilldown cannot return an API archive')
  await db.adReport.update({where:{id:'s'},data:{uploadBatchId:'previous'}})
  assert.equal((await (await pairedRaw(0)).json()).data.row.marker,'search')
  await db.adKeyword.update({where:{id:'paired'},data:{reportId:null}})
  assert.equal((await pairedRaw(0)).status,404)
  await db.adKeyword.update({where:{id:'paired'},data:{reportId:'s'}})
  await db.adRecommendation.create({data:{id:'search-batch',adReportId:'s',adAccountId:'a',version:'fixture-s',result:{}}})
  const raw=(id,index)=>load('@/app/api/v1/ads/reports/[id]/result/route').GET(
    new NextRequest('http://localhost/api/v1/ads/reports/'+id+'/result?rawRow='+index),{params:{id}})
  for(const [id,marker] of [['s','search'],['r','target']]){
    const {data}=await (await raw(id,0)).json()
    assert.equal(data.reportId,id)
    assert.equal(data.row.marker,marker)
    assert.equal((await raw(id,1)).status,400)
    assert.equal((await raw(id,'0x0')).status,400)
  }
  await db.adKeyword.update({where:{id:ids[0]},data:{updatedAt:new Date(100)}})
  assert.equal((await page(1))[0].needsReselection,true)
  const stalePreview=await load('@/app/api/v1/ads/api/route').POST(new NextRequest('http://localhost/api/v1/ads/api',{
    method:'POST',body:JSON.stringify({accountId:'a',recommendationId:'batch'})
  }))
  assert.equal(stalePreview.status,409)
  assert.equal((await download()).status,409)
  assert.equal(await db.auditLog.count(),2)
  await db.adKeyword.update({where:{id:ids[0]},data:{updatedAt:new Date()}})
  assert.equal((await page(1))[0].needsReselection,false)
  console.log('PASS pre-binding selection blocks preview and export until reviewed')
  const bulkModule=load('@/lib/ads/bulk-table')
  let generated=false
  injected['@/lib/ads/bulk-table']={async generateBulkTable(inputs){
    const file=await bulkModule.generateBulkTable(inputs)
    await db.adAccount.update({where:{id:'a'},data:{updatedAt:new Date(4000)}})
    generated=true
    return file
  }}
  try{
    const stopped=await load('@/app/api/v1/ads/bulk-table/route').POST(new NextRequest('http://localhost/api/v1/ads/bulk-table',{
      method:'POST',body:JSON.stringify({accountId:'a',recommendationId:'batch'})
    }))
    assert.equal(generated,true)
    assert.equal(stopped.status,403)
    assert.match(stopped.headers.get('content-type'),/json/)
    assert.equal(await db.auditLog.count(),2)
  }finally{delete injected['@/lib/ads/bulk-table']}
  console.log('PASS account change during workbook generation prevents export')
  const response=await download()
  assert.equal(response.status,200)
  const book=new (require('exceljs').Workbook)()
  await book.xlsx.load(await browserDownload(response))
  const sheet=book.worksheets[0]
  assert.equal(sheet.rowCount,3)
  const col=sheet.getRow(1).values.indexOf('Keyword ID')
  assert.deepEqual([2,3].map(i=>sheet.getRow(i).getCell(col).value),ids.map(id=>'target-'+id))
  await db.role.update({where:{id:'editor'},data:{isActive:false}})
  assert.equal((await accounts()).status,403)
  assert.equal((await changeName('a')).status,403)
  assert.equal((await markets()).status,403)
  injected['@/lib/ads/engine-client']={runParse:async()=>assert.fail('unexpected parser call')}
  const upload=load('@/app/api/v1/ads/reports/upload/route').POST
  assert.equal((await upload(new NextRequest('http://localhost/api/v1/ads/reports/upload',{method:'POST'}))).status,403)
  assert.equal((await download()).status,403)
  assert.equal(await db.auditLog.count(),3)
  await db.role.update({where:{id:'editor'},data:{isActive:true}})
  await db.permission.create({data:{id:'manage',code:'ads:admin',module:'ads',name:'manage',displayName:'fixture'}})
  await db.rolePermission.create({data:{roleId:'editor',permissionId:'manage'}})
  assert.deepEqual((await (await accounts()).json()).data.items[0].access,{live:true,receipts:true,upload:true})
  assert.equal((await changeName('other')).status,404)
  await db.adMarketplace.create({data:{marketplaceId:'fixture-new',code:'ZZ',name:'sample',adEndpoint:'fixture.invalid'}})
  const createAccount=()=>load('@/app/api/v1/ads/accounts/route').POST(
    new NextRequest('http://localhost/api/v1/ads/accounts',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({marketplaceId:'fixture-new',name:'sample'})}))
  const deactivate=()=>load('@/app/api/v1/ads/accounts/[id]/route').DELETE(
    new NextRequest('http://localhost/api/v1/ads/accounts/a',{method:'DELETE'}),{params:{id:'a'}})
  const files=new Set()
  injected['fs/promises']={mkdir:async()=>{},writeFile:async file=>files.add(file),unlink:async file=>files.delete(file)}
  injected['@prisma/client']=require(process.env.ADS_FIXTURE_CLIENT)
  const parsed={columns:['sample'],rowCount:1,summary:{},rawRows:[{sample:1}]}
  injected['@/lib/ads/engine-client']={runParse:async()=>({ok:true,reports:{search:parsed,targeting:parsed}})}
  const uploadPair=(kinds=['search','targeting'],batchId,end='2025-01-02')=>{
    const form=new FormData()
    form.set('accountId','a')
    form.set('startDate','2025-01-01')
    form.set('endDate',end)
    if(batchId) form.set('uploadBatchId',batchId)
    for(const kind of kinds) form.set(kind+'File',new Blob(['sample\n1']),kind+'.csv')
    return load('@/app/api/v1/ads/reports/upload/route').POST(
      new NextRequest('http://localhost/api/v1/ads/reports/upload',{method:'POST',body:form}))
  }
  const beforeReports=await db.adReport.count()
  const parser=injected['@/lib/ads/engine-client']
  for(const targeting of [undefined,{...parsed,rowCount:2},{...parsed,rawRows:[null]}]){
    injected['@/lib/ads/engine-client']={runParse:async()=>({ok:true,reports:{search:parsed,targeting}})}
    assert.equal((await uploadPair()).status,422)
    assert.equal(files.size,0)
    assert.equal(await db.adReport.count(),beforeReports)
    assert.equal(await db.auditLog.count(),3)
  }
  injected['@/lib/ads/engine-client']=parser
  console.log('PASS incomplete pair and inconsistent rows rejected')
  const audit=load('@/lib/ads/audit')
  let attempted=false
  injected['@/lib/ads/audit']={writeAdsAuditLog:async (params,tx)=>{
    attempted=true
    return audit.writeAdsAuditLog({...params,userId:'missing-fixture-user'},tx)
  }}
  failure=null
  console.error=(_,error)=>{failure=error?.code}
  try {
    assert.equal((await uploadPair()).status,500)
    assert.equal(failure,'P2003')
    assert.equal(files.size,0)
    assert.equal(await db.adReport.count(),beforeReports)
    failure=null
    assert.equal((await deactivate()).status,500)
    assert.equal(failure,'P2003')
    assert.equal((await checkScope('a')).status,200)
    failure=null
    assert.equal((await createAccount()).status,500)
    assert.equal(failure,'P2003')
    assert.equal(await db.adAccount.count({where:{marketplaceId:'fixture-new'}}),0)
    failure=null
    attempted=false
    assert.equal((await changeName('a')).status,500)
  } finally {
    console.error=log
    injected['@/lib/ads/audit']=audit
  }
  assert.ok(attempted)
  assert.equal(failure,'P2003')
  assert.equal((await db.adAccount.findUniqueOrThrow({where:{id:'a'}})).name,'fixture')
  assert.equal(await db.auditLog.count(),3)
  assert.equal((await changeName('a')).status,200)
  assert.equal((await db.adAccount.findUniqueOrThrow({where:{id:'a'}})).name,'sample')
  assert.equal(await db.auditLog.count(),4)
  assert.equal((await createAccount()).status,201)
  assert.equal((await createAccount()).status,409)
  assert.equal(await db.auditLog.count(),5)
  assert.equal((await uploadPair()).status,201)
  assert.equal(files.size,2)
  assert.equal(await db.adReport.count(),beforeReports+2)
  assert.equal(await db.auditLog.count(),7)
  console.log('PASS paired upload audit failure rollback and retry')
  for(const [kind,type] of [['search','SEARCH_TERM'],['targeting','TARGETING']]){
    injected['@/lib/ads/engine-client']={runParse:async()=>({ok:true,reports:{[kind]:parsed}})}
    const single=await uploadPair([kind])
    assert.equal(single.status,201)
    const {data}=await single.json()
    assert.deepEqual(data.reports.map(r=>r.reportType),[type])
    assert.equal(data.consistencyCheck,null)
    assert.equal(await db.adReport.count({where:{uploadBatchId:data.uploadBatchId}}),1)
  }
  assert.equal(files.size,4)
  assert.equal(await db.auditLog.count(),9)
  console.log('PASS standalone search and targeting reports')
  const memoryFiles=injected['fs/promises']
  injected['fs/promises']={...memoryFiles,readFile:async file=>{
    assert.ok(files.has(file))
    return Buffer.from('Spend,Clicks,Sales,Purchases\n2,3,8,1\n')
  }}
  injected['@/lib/ads/engine-client']=undefined
  const validReader=injected['fs/promises'].readFile
  const priorCsvCount=await db.adReport.count()
  let reads=0
  injected['fs/promises'].readFile=async file=>++reads===1
    ? validReader(file) : Buffer.from('Spend,Clicks,Sales,Purchases\n')
  assert.equal((await uploadPair()).status,422)
  assert.equal(reads,2)
  assert.equal(files.size,4)
  assert.equal(await db.adReport.count(),priorCsvCount)
  assert.equal(await db.auditLog.count(),9)
  injected['fs/promises'].readFile=validReader
  const actual=await uploadPair()
  assert.equal(actual.status,201)
  const {data:batch}=await actual.json()
  const stored=await db.adReport.findMany({where:{uploadBatchId:batch.uploadBatchId}})
  assert.equal(stored.length,2)
  for(const report of stored){
    assert.equal(report.rowCount,1)
    assert.equal(Number(report.rawRows[0].spend),2)
  }
  const archivedBeforeInvalid=files.size
  for(const end of ['2025-02-29','2025-04-31','2025-13-01','2024-12-31']){
    const invalid=await uploadPair(['search'],undefined,end)
    assert.equal(invalid.status,422)
    assert.equal((await invalid.json()).code,'VALIDATION_ERROR')
  }
  assert.equal(files.size,archivedBeforeInvalid)
  console.log('PASS invalid calendar dates rejected before archive')
  const split=require('node:crypto').randomUUID()
  assert.equal((await uploadPair(['search'],split)).status,201)
  const afterFirst=files.size
  assert.equal((await uploadPair(['search'],split)).status,409)
  assert.equal((await uploadPair(['targeting'],split,'2025-01-03')).status,409)
  assert.equal(files.size,afterFirst)
  injected['fs/promises'].readFile=async()=>Buffer.from('Spend,Clicks,Sales,Purchases\n4,3,8,1\n')
  const paired=await uploadPair(['targeting'],split)
  injected['fs/promises'].readFile=validReader
  assert.equal(paired.status,201)
  const check=(await paired.json()).data.consistencyCheck
  assert.equal(check.spendDiffPct,50)
  assert.equal(check.warning,true)
  for(const row of await db.adReport.findMany({where:{uploadBatchId:split}})){
    assert.deepEqual(row.consistencyCheck,check)
  }
  assert.equal(await db.adReport.count({where:{uploadBatchId:split}}),2)
  const analyze=load('@/app/api/v1/ads/reports/[id]/analyze/route').POST
  const verifyBlocked=async id=>{
    const response=await analyze(new NextRequest('http://localhost/api/v1/ads/reports/'+id+'/analyze',
      {method:'POST',body:JSON.stringify({force:true})}),{params:{id}})
    assert.equal(response.status,422)
    assert.equal((await response.json()).code,'CONSISTENCY_MISMATCH')
  }
  const splitRows=await db.adReport.findMany({where:{uploadBatchId:split}})
  const analyzeStatus=async()=> (await analyze(new NextRequest('http://localhost/api/v1/ads/reports/'+splitRows[0].id+'/analyze',
    {method:'POST'}),{params:{id:splitRows[0].id}})).status
  await db.role.update({where:{id:'editor'},data:{isActive:false}})
  assert.equal(await analyzeStatus(),403)
  await db.role.update({where:{id:'editor'},data:{isActive:true}})
  await db.adMarketplace.update({where:{marketplaceId},data:{isActive:false}})
  assert.equal(await analyzeStatus(),404)
  await db.adMarketplace.update({where:{marketplaceId},data:{isActive:true}})
  await db.adAccount.update({where:{id:'a'},data:{isActive:false}})
  assert.equal(await analyzeStatus(),404)
  await db.adAccount.update({where:{id:'a'},data:{isActive:true}})
  console.log('PASS inactive role, marketplace and account denied before analysis')
  for(const row of splitRows) await verifyBlocked(row.id)
  await db.adReport.update({where:{id:splitRows[0].id},data:{consistencyCheck:{warning:false}}})
  await db.adReport.update({where:{id:splitRows[1].id},data:{consistencyCheck:{warning:false}}})
  await verifyBlocked(splitRows[0].id)
  await db.adReport.update({where:{id:splitRows[1].id},data:{summary:{}}})
  const missingPair=await analyze(new NextRequest('http://localhost/api/v1/ads/reports/'+splitRows[0].id+'/analyze',
    {method:'POST'}),{params:{id:splitRows[0].id}})
  assert.equal(missingPair.status,422)
  assert.equal((await missingPair.json()).code,'INCOMPLETE_PAIR')
  assert.equal(await db.adReport.count({where:{uploadBatchId:split,analyzeStatus:'UPLOADED'}}),2)
  console.log('PASS both analysis entries block mismatch including stale first report')
  const reverse=require('node:crypto').randomUUID()
  assert.equal((await uploadPair(['targeting'],reverse)).status,201)
  injected['fs/promises'].readFile=async()=>Buffer.from('Spend,Clicks,Sales,Purchases\n5,3,8,1\n')
  const reversePair=await uploadPair(['search'],reverse)
  injected['fs/promises'].readFile=validReader
  assert.equal(reversePair.status,201)
  assert.equal((await reversePair.json()).data.consistencyCheck.spendDiffPct,60)
  const reverseRows=await db.adReport.findMany({where:{uploadBatchId:reverse}})
  assert.equal(reverseRows.length,2)
  for(const row of reverseRows) await verifyBlocked(row.id)
  console.log('PASS targeting-first split upload blocks both analysis entries')
  const day=new Date('2025-07-01T00:00:00Z')
  for(const row of reverseRows){
    await db.adReport.update({where:{id:row.id},data:{
      consistencyCheck:{warning:false},startDate:day,endDate:day,uploadBatchId:require('node:crypto').randomUUID()
    }})
  }
  const target=reverseRows.find(r=>r.reportType==='TARGETING')
  const search=reverseRows.find(r=>r.reportType==='SEARCH_TERM')
  await verifyBlocked(target.id)
  for(const summary of [{},{orders:1},{spend:1},{spend:'2',orders:1}]){
    await db.adReport.update({where:{id:search.id},data:{summary}})
    const incomplete=await analyze(new NextRequest('http://localhost/api/v1/ads/reports/'+target.id+'/analyze',
      {method:'POST'}),{params:{id:target.id}})
    assert.equal(incomplete.status,422)
    assert.equal((await incomplete.json()).code,'INCOMPLETE_PAIR')
  }
  assert.equal(await db.adReport.count({where:{id:{in:[target.id,search.id]},analyzeStatus:'UPLOADED'}}),2)
  console.log('PASS missing or mistyped summary blocks fallback analysis')
  const nextDay=new Date('2025-07-02T00:00:00Z')
  await db.adReport.update({where:{id:search.id},data:{startDate:nextDay,endDate:nextDay}})
  const noMatch=await analyze(new NextRequest('http://localhost/api/v1/ads/reports/'+target.id+'/analyze',
    {method:'POST'}),{params:{id:target.id}})
  assert.equal((await noMatch.json()).code,'MISSING_SEARCH_REPORT')
  const incompleteSingle=await analyze(new NextRequest('http://localhost/api/v1/ads/reports/'+search.id+'/analyze',
    {method:'POST'}),{params:{id:search.id}})
  assert.equal(incompleteSingle.status,422)
  assert.equal((await incompleteSingle.json()).code,'INCOMPLETE_REPORT')
  assert.equal((await db.adReport.findUnique({where:{id:search.id}})).analyzeStatus,'UPLOADED')
  console.log('PASS incomplete standalone report cannot enter degraded analysis')
  console.log('PASS inclusive single-day fallback excludes adjacent day')
  await db.adReport.update({where:{id:search.id},data:{summary:search.summary}})
  const scopedDb=db.$extends({query:{adReport:{async updateMany({args,query}){
    await db.adAccount.update({where:{id:'a'},data:{isActive:false}})
    return query(args)
  }}}})
  injected['@/lib/prisma'].prisma=scopedDb
  try{
    const raced=await load('@/app/api/v1/ads/reports/[id]/analyze/route').POST(
      new NextRequest('http://localhost/api/v1/ads/reports/'+search.id+'/analyze',{method:'POST'}),
      {params:{id:search.id}})
    assert.equal(raced.status,409)
    assert.equal((await db.adReport.findUnique({where:{id:search.id}})).analyzeStatus,'UPLOADED')
  } finally {
    injected['@/lib/prisma'].prisma=db
    await db.adAccount.update({where:{id:'a'},data:{isActive:true}})
  }
  console.log('PASS account deactivated immediately before analysis state transition')
  const concurrentBatch=require('node:crypto').randomUUID()
  const fileCount=files.size
  const attempts=await Promise.all([uploadPair(['search'],concurrentBatch),uploadPair(['search'],concurrentBatch)])
  assert.deepEqual(attempts.map(r=>r.status).sort(),[201,409])
  assert.equal(await db.adReport.count({where:{uploadBatchId:concurrentBatch}}),1)
  assert.equal(files.size,fileCount+1)
  console.log('PASS concurrent upload keeps one file and one report')
  console.log('PASS split batch rejects duplicate and changed window')
  console.log('PASS real offline CSV parser through paired upload')
  {
  const {parseReportRows}=load('@/lib/ads/report-json')
  const {archiveTerms,reportVersion}=load('@/lib/ads/report-archive')
  const raw=parseReportRows('[{"campaignId":9007199254740993,"adGroupId":2,"clicks":4,"impressions":10,"cost":1,"sales7d":2,"purchases7d":1,"searchTerm":"fixture"}]')
  assert.equal(raw[0].campaignId,'9007199254740993')
  raw.push({...raw[0],searchTerm:'fixture2'})
  const scope={accountId:'a',profileId:'42',startDate:'2026-10-01',endDate:'2026-10-07',reportId:require('crypto').randomUUID()}
  await db.adAccount.update({where:{id:'a'},data:{externalId:'42'}})
  const archive=(rows,extra={})=>db.$transaction(tx=>archiveTerms(tx,{...scope,...extra},rows))
  const saved=await Promise.all([archive(raw),archive([...raw].reverse(),{reportId:require('crypto').randomUUID()})])
  assert.equal(saved.filter(r=>r.created).length,1)
  assert.equal(saved[0].id,saved[1].id)
  assert.equal((await archive([{...raw[0],cost:2},raw[1]])).created,true)
  await assert.rejects(archive(raw,{profileId:'99'}))
  await assert.rejects(archive([{...raw[0],sales7d:null}]))
  const snapshot=await db.adReport.findUniqueOrThrow({where:{id:saved[0].id}})
  const reportBinding=async()=>{
    const response=await load('@/app/api/v1/ads/reports/route').GET(new NextRequest('http://localhost/api/v1/ads/reports?accountId=a&source=API&limit=100'))
    const item=(await response.json()).data.items.find(r=>r.id===snapshot.id)
    assert.ok(!('externalId' in item)&&!('consistencyCheck' in item)&&!('profileTag' in item))
    return item.binding
  }
  assert.equal(await reportBinding(),'matched')
  const windowReports=async suffix=>load('@/app/api/v1/ads/reports/route').GET(new NextRequest(
    'http://localhost/api/v1/ads/reports?accountId=a&source=API&reportType=SEARCH_TERM&startDate=2026-10-01&limit=1'+suffix))
  assert.equal((await windowReports('')).status,400)
  assert.equal((await windowReports('&endDate=2026-09-30')).status,400)
  const historyVersion=(await db.adAccount.findUniqueOrThrow({where:{id:'a'}})).updatedAt.toISOString()
  assert.equal((await history('?accountId=a&accountVersion='+historyVersion)).status,200)
  assert.equal((await history('?accountId=a&accountVersion='+new Date(0).toISOString())).status,409)
  assert.equal((await history('?accountVersion='+historyVersion)).status,400)
  assert.equal((await history('?accountId=a&accountId=b')).status,400)
  const versionFilter='&endDate=2026-10-07&accountVersion='
  const currentVersionISO=(await db.adAccount.findUniqueOrThrow({where:{id:'a'}})).updatedAt.toISOString()
  assert.equal((await windowReports(versionFilter+currentVersionISO)).status,200)
  const staleWindow=await windowReports(versionFilter+new Date(0).toISOString())
  assert.equal(staleWindow.status,409)
  assert.ok(!(await staleWindow.json()).data)
  assert.equal((await windowReports(versionFilter+currentVersionISO+'&accountId=b')).status,400)
  const windowPage=async n=>(await (await windowReports('&endDate=2026-10-07&page='+n)).json()).data
  const w1=await windowPage(1),w2=await windowPage(2)
  assert.equal(w1.pagination.total,2)
  assert.notEqual(w1.items[0].id,w2.items[0].id)
  assert.equal((await (await windowReports('&endDate=2026-10-08')).json()).data.items.length,0)
  const locate=await windowReports('&endDate=2026-10-07&reportId='+encodeURIComponent(w2.items[0].id))
  assert.deepEqual((await locate.json()).data.items.map(r=>r.id),[w2.items[0].id])
  assert.equal((await (await windowReports('&endDate=2026-10-07&reportId=missing')).json()).data.items.length,0)
  console.log('PASS exact report window and distinct version pages')
  await db.adReport.update({where:{id:snapshot.id},data:{consistencyCheck:{checked:true}}})
  assert.equal(await reportBinding(),'unknown')
  await db.adReport.update({where:{id:snapshot.id},data:{consistencyCheck:snapshot.consistencyCheck}})
  assert.equal(snapshot.summary.spend,2)
  assert.equal(snapshot.summary.impressions,20)
  await db.adReport.update({where:{id:snapshot.id},data:{summary:{...snapshot.summary,orders:0}}})
  await assert.rejects(archive(raw),/历史报告/)
  await db.adReport.update({where:{id:snapshot.id},data:{summary:snapshot.summary}})
  assert.equal((await archive(raw)).created,false)
  assert.equal(reportVersion(scope,raw.map(r=>({...r,campaignName:'new name',adGroupName:'group'}))),snapshot.id)
  assert.notEqual(reportVersion({...scope,profileId:'other'},raw),snapshot.id)
  assert.equal(snapshot.rawRows[0].campaignId,'9007199254740993')
  console.log('PASS report archive deduplication, revision and scope')
  const manual=await analyze(new NextRequest('http://localhost/api/v1/ads/reports/'+snapshot.id+'/analyze',{method:'POST'}),{params:{id:snapshot.id}})
  assert.equal(manual.status,404)
  injected['@/lib/crypto-utils']={decrypt:()=> 'fixture-only'}
  const {importSearchReport}=load('@/lib/ads/report-import')
  const fake=require('crypto').randomBytes(32).toString('hex')
  await db.adAccount.update({where:{id:'a'},data:{clientId:fake,clientSecret:fake,refreshToken:fake}})
  {
    const live=load('@/app/api/v1/ads/live/route').POST
    const call=body=>live(new NextRequest('http://localhost/api/v1/ads/live',{method:'POST',
      headers:{host:'localhost',origin:'http://localhost','content-type':'application/json'},
      body:JSON.stringify({accountId:'a',...body})}))
    const original=global.fetch
    let calls=0
    global.fetch=async()=>{calls++;throw Error('no external requests')}
    try{
      const expired=await call({action:'searchReport',period:{startDate:'2000-01-01',endDate:'2000-01-07'}})
      assert.equal(expired.status,409)
      assert.equal((await expired.json()).code,'REPORT_WINDOW_EXPIRED')
      for(const extra of [{},{action:'searchReport'}]){
        assert.equal((await call({...extra,accountVersion:'stale'})).status,400)
        const stale=await call({...extra,accountVersion:new Date(0).toISOString()})
        assert.equal(stale.status,409)
        assert.equal((await stale.json()).code,'ACCOUNT_CHANGED')
      }
      assert.equal((await call({action:'verifyExport',scope:'unknown'})).status,403)
      assert.equal((await call({action:'verifyExport',scope:'unknown',period:{}})).status,400)
      assert.equal((await call({action:'unsupported'})).status,400)
      assert.equal((await call({period:{}})).status,400)
      assert.equal(calls,0)
    }finally{global.fetch=original}
    console.log('PASS stale window and unknown operation cannot trigger live requests')
  }
  {
    const auth=injected['@/lib/auth-unified'],originalActor=auth.getUserFromRequest
    const clock=Date.now
    let reports=0
    injected['@/lib/ads/day-report']={dailyReport:async()=>{reports++;return {status:'ready',sources:[]}}}
    try{
      const live=load('@/app/api/v1/ads/live/route').POST
      const call=(action,extra)=>live(new NextRequest('http://localhost/api/v1/ads/live',{method:'POST',
        headers:{host:'localhost',origin:'http://localhost','content-type':'application/json'},
        body:JSON.stringify({accountId:'a',action,...extra})}))
      const start=Date.parse('2026-12-24T18:00:00Z')
      Date.now=()=>start
      const result=await (await call('searchReport',{window:'today'})).json()
      assert.equal(result.stockScope,undefined)
      assert.ok(result.exportScope)
      const ref={scope:result.exportScope}
      const verify=()=>call('verifyExport',ref)
      assert.deepEqual(await (await verify()).json(),{verified:true})
      assert.equal((await call('promotedStock',ref)).status,403)
      const roles=await db.userRole.findMany({where:{userId:'fixture'},select:{roleId:true}})
      await db.user.create({data:{id:'export-peer',email:'export-peer@example.invalid',isApproved:true}})
      await db.userRole.createMany({data:roles.map(r=>({...r,userId:'export-peer'}))})
      auth.getUserFromRequest=async()=>({id:'export-peer'})
      const own=await (await call('searchReport',{window:'today'})).json()
      assert.ok(own.exportScope)
      assert.equal((await call('verifyExport',{scope:own.exportScope})).status,200)
      assert.equal((await verify()).status,403)
      auth.getUserFromRequest=originalActor
      assert.equal((await call('verifyExport',{scope:own.exportScope})).status,403)
      await db.userRole.deleteMany({where:{userId:'export-peer'}})
      await db.user.delete({where:{id:'export-peer'}})
      Date.now=()=>start+1799999
      assert.equal((await verify()).status,200)
      Date.now=()=>start+1800000
      assert.equal((await verify()).status,403)
      Date.now=clock
      const {updatedAt}=await db.adAccount.findUniqueOrThrow({where:{id:'a'}})
      await db.adAccount.update({where:{id:'a'},data:{updatedAt:new Date(updatedAt.getTime()+1000)}})
      assert.equal((await verify()).status,403)
      await db.adAccount.update({where:{id:'a'},data:{updatedAt}})
      assert.equal(reports,2)
      injected['@/lib/ads/day-report'].dailyReport=async()=>({status:'pending',state:'queued',retrySeconds:60})
      const queued=await (await call('searchReport',{window:'today'})).json()
      assert.equal(queued.status,'pending')
      assert.ok(result.accountScope)
      assert.equal(queued.accountScope,result.accountScope)
      assert.equal(queued.exportScope,undefined)
      assert.equal(queued.stockScope,undefined)
      injected['@/lib/ads/day-report'].dailyReport=async()=>{
        Date.now=()=>Date.parse('2026-12-25T08:00:01Z')
        return {status:'ready',sources:[]}
      }
      for(const window of ['today','yesterday']){
        Date.now=()=>Date.parse('2026-12-25T07:59:59Z')
        const crossed=await call('searchReport',{window})
        Date.now=clock
        assert.equal(crossed.status,409)
        const error=await crossed.json()
        assert.equal(error.code,'REPORT_WINDOW_EXPIRED')
        assert.equal(error.exportScope,undefined)
      }
      injected['@/lib/ads/day-report'].dailyReport=async()=>({status:'ready',sources:[{products:[{sku:'fixture',asin:'sample'}]}]})
      for(const window of ['today','yesterday']){
        Date.now=()=>Date.parse('2026-12-25T07:59:59Z')
        const snapshot=await (await call('searchReport',{window})).json()
        assert.ok(snapshot.stockScope)
        assert.equal((await call('verifyExport',{scope:snapshot.exportScope})).status,200)
        Date.now=()=>Date.parse('2026-12-25T08:00:00Z')
        for(const action of ['verifyExport','promotedStock']){
          const denied=await call(action,{scope:snapshot.stockScope})
          assert.equal(denied.status,409)
          assert.equal((await denied.json()).code,'REPORT_WINDOW_EXPIRED')
        }
        Date.now=clock
      }
      console.log('PASS export without products is actor-bound, expires at 30 minutes and never rerequests')
      const reportsApi=load('@/lib/ads/live-report')
      injected['@/lib/ads/live-report']={...reportsApi,readSearchReport:async()=>{
        reports++
        return {status:'ready',sources:[],items:[],rowCount:0}
      }}
      const recent=load('@/app/api/v1/ads/live/route').POST
      const recentCall=body=>recent(new NextRequest('http://localhost/api/v1/ads/live',{method:'POST',
        headers:{host:'localhost',origin:'http://localhost','content-type':'application/json'},
        body:JSON.stringify({accountId:'a',...body})}))
      const snapshot=await (await recentCall({action:'searchReport',window:'recent'})).json()
      assert.ok(snapshot.exportScope)
      assert.equal((await recentCall({action:'verifyExport',scope:snapshot.exportScope})).status,200)
      assert.equal((await recentCall({action:'promotedStock',scope:snapshot.exportScope})).status,403)
      assert.equal(reports,3)
      console.log('PASS recent export check never triggers a second report or permits stock lookup')
    }finally{
      Date.now=clock
      auth.getUserFromRequest=originalActor
      delete injected['@/lib/ads/day-report']
      delete injected['@/lib/ads/live-report']
    }
  }
  const fixtureFetch=async(url,options)=>{
    const pathname=new URL(url).pathname
    if(pathname.endsWith('/token'))return Response.json({access_token:'fixture'})
    if(pathname.endsWith('/profiles'))return Response.json([{countryCode:'US',currencyCode:'USD',profileId:'42',accountInfo:{marketplaceStringId:'ATVPDKIKX0DER'}}])
    if(pathname==='/reporting/reports')return Response.json({...JSON.parse(options.body),status:'COMPLETED',reportId:scope.reportId,url:'https://fixture.s3.amazonaws.com/sample'})
    assert.equal(pathname,'/sample')
    assert.equal(options.headers,undefined)
    return new Response(require('zlib').gzipSync(JSON.stringify([{...raw[0],searchTerm:'from API',campaignName:'Campaign A',adGroupName:'Group A'}])))
  }
  const sync=()=>importSearchReport(db,'fixture','a',fixtureFetch)
  for(const [failAt,manual] of [['IMPORT'],['REPORT_COMPLETE'],['IMPORT','first'],['REPORT_COMPLETE','second'],[null,'first'],[null,'second'],[null]]){
    // Independent connections race on the same report. Hold the first transaction before its audit insert.
    const other=new PrismaClient({datasourceUrl:url.href})
    const paused=Promise.withResolvers(),release=Promise.withResolvers()
    const primary=db.$extends({query:{auditLog:{async create({args,query}){
      if(args.data.action==='IMPORT'){
        paused.resolve(args.data.entityId)
        await release.promise
        if(failAt==='IMPORT')args.data.userId='missing-user'
      }
      return query(args)
    },async upsert({args,query}){
      if(failAt==='REPORT_COMPLETE'&&args.create.action==='REPORT_COMPLETE')args.create.userId='missing-user'
      return query(args)
    }}}})
    const request=(url,opt)=>new URL(url).pathname==='/sample'?
      new Response(require('zlib').gzipSync(JSON.stringify([{...raw[0],searchTerm:'parallel fixture'}]))):fixtureFetch(url,opt)
    const run=(client,revision)=>load('@/lib/ads/report-import').importSearchReport(client,'fixture','a',request,
      {scope:revision,worker:'isolated',check:async()=>true})
    const manualRun=client=>load('@/lib/ads/report-import').importSearchReport(client,'fixture','a',request)
    const first=manual==='first'?manualRun(primary):run(primary,'import-race')
    const timer=setTimeout(()=>release.resolve(),2500)
    try{
      const id=await Promise.race([paused.promise,first.then(()=>{throw Error('expected audit insert')})])
      assert.equal(await other.adReport.findUnique({where:{id}}),null)
      if(manual==='first'){
        const free=await other.$queryRaw`SELECT id FROM ad_accounts WHERE id='a' FOR UPDATE SKIP LOCKED`
        assert.equal(free.length,0)
      }
      const second=manual==='second'?manualRun(other):run(other,'import-race')
      const waitForLock=async()=>{
        while(true){
          const locks=await db.$queryRaw`SELECT 1 AS waiting FROM pg_locks
            WHERE locktype='advisory' AND NOT granted AND objid=hashtext(${id})::oid`
          if(locks.length){release.resolve();return}
          if(await Promise.race([release.promise.then(()=>true),new Promise(r=>setTimeout(()=>r(false),15))]))
            throw Error('second connection did not wait on the report lock')
        }
      }
      const [initial,successor]=await Promise.all([
        failAt?assert.rejects(first,e=>e.code==='P2003'):first,second,waitForLock()
      ])
      if(!failAt)assert.equal(initial.saved.created,true)
      assert.equal(successor.saved.created,!!failAt)
      assert.equal(successor.saved.id,id)
      const imports={action:'IMPORT',entityType:'AdReport',entityId:id}
      const completed={action:'REPORT_COMPLETE',details:{path:['id'],equals:id}}
      assert.equal(await db.auditLog.count({where:imports}),1)
      if(failAt&&manual==='second'){
        assert.equal(await db.auditLog.count({where:completed}),0)
        const retry=await run(other,'import-race')
        assert.equal(retry.saved.id,id)
        assert.equal(retry.saved.created,false)
        assert.equal(await db.auditLog.count({where:imports}),1)
      }
      assert.equal(await db.auditLog.count({where:completed}),1)
      assert.equal((await run(other,'import-race')).reused,true)
      if(manual){
        const audit=await db.auditLog.findFirstOrThrow({where:imports})
        assert.equal(audit.details.delegation,manual===(failAt?'second':'first')?undefined:'import-race')
        console.log('PASS manual '+manual+' races scheduled import without changing audit ownership')
      }
      if(failAt||manual){
        assert.equal((await terms(id,'a')).status,200)
        await db.auditLog.deleteMany({where:{OR:[imports,completed]}})
        await db.adReport.delete({where:{id}})
        if(failAt)console.log('PASS waiting connection recovers failed '+failAt+' transaction with one report and receipt')
        continue
      }
      await db.auditLog.create({data:{...imports,userId:'fixture'}})
      assert.equal((await terms(id,'a')).status,422)
      const raceArchive=load('@/lib/ads/report-archive')
      const descriptor={accountId:'a',profileId:'42',startDate:successor.startDate,endDate:successor.endDate}
      assert.equal(await raceArchive.archiveStatus(other,descriptor,id),'unverified')
      await assert.rejects(run(other,'import-race'),/已完成归档需复核/)
      await assert.rejects(run(other,'duplicate-proof'),/历史报告/)
      await assert.rejects(load('@/lib/ads/term-receipt').saveTermReceipts(other,'fixture','a',id,
        [{row:0,decision:'继续观察',outcome:'保留观察'}]),/缺少可信归档/)
      await db.auditLog.deleteMany({where:imports})
      await assert.rejects(run(other,'no-import-proof'),/历史报告/)
      assert.equal(await db.auditLog.count({where:completed}),1)
      await db.auditLog.deleteMany({where:completed})
      await db.adReport.delete({where:{id}})
      console.log('PASS independent connections, single import and completion, no receipt on orphan reuse')
    }finally{clearTimeout(timer);release.resolve();await other.$disconnect()}
  }
  let issued
  const pending=await load('@/lib/ads/report-import').importSearchReport(db,'fixture','a',async(url,opt)=>{
    if(new URL(url).pathname==='/reporting/reports'){
      issued=JSON.parse(opt.body)
      return Response.json({reportId:scope.reportId,status:'PENDING'})
    }
    return fixtureFetch(url,opt)
  })
  assert.equal(pending.status,'pending')
  assert.equal(pending.retrySeconds,20)
  assert.equal(pending.state,'queued')
  const cursor=await db.systemConfig.findFirstOrThrow({where:{key:{startsWith:'ads.sp.pending.'}}})
  assert.deepEqual(Object.keys(JSON.parse(cursor.value)).sort(),['endDate','id','startDate'])
  const expired=JSON.stringify({id:scope.reportId,startDate:'2000-01-01',endDate:'2000-01-07'})
  await db.systemConfig.update({where:{id:cursor.id},data:{value:expired}})
  let externalCalls=0
  await assert.rejects(importSearchReport(db,'fixture','a',async()=>{externalCalls++;throw Error()}),/超出自动续查/)
  assert.equal(externalCalls,0)
  assert.equal((await db.systemConfig.findUniqueOrThrow({where:{id:cursor.id}})).value,expired)
  const recovery={startDate:'2000-01-01',endDate:'2000-01-07',confirmResume:true}
  const resumePaths=[]
  const resume=(options,empty=false,key)=>load('@/lib/ads/report-import').importSearchReport(db,'fixture','a',async(url,init)=>{
    const path=new URL(url).pathname
    resumePaths.push(path)
    if(empty&&path==='/sample')return new Response(require('zlib').gzipSync('[]'))
    assert.notEqual(path,'/reporting/reports')
    if(path.endsWith('/'+scope.reportId)){
      assert.equal(init.method,'GET')
      return Response.json({...issued,startDate:options.startDate,endDate:options.endDate,
        status:'COMPLETED',reportId:scope.reportId,url:'https://fixture.s3.amazonaws.com/sample'})
    }
    return fixtureFetch(url,init)
  },undefined,key?undefined:options,key?historicVersion:undefined,key)
  await assert.rejects(resume({...recovery,confirmResume:false}),/期间不符/)
  await assert.rejects(resume({...recovery,endDate:'2000-01-08'}),/期间不符/)
  assert.deepEqual(resumePaths,[])
  const historicVersion=(await db.adAccount.findUniqueOrThrow({where:{id:'a'}})).updatedAt.toISOString()
  const inspectOld=()=>load('@/lib/ads/report-import').manualArchiveState(db,'fixture','a',historicVersion)
  const historicalState=await inspectOld()
  assert.match(historicalState.resumeKey,/^[a-f0-9]{64}$/)
  assert.equal(historicalState.startDate,recovery.startDate)
  assert.ok(!JSON.stringify(historicalState).includes(scope.reportId))
  await db.systemConfig.update({where:{id:cursor.id},data:{value:expired+' '}})
  await assert.rejects(importSearchReport(db,'fixture','a',async()=>{externalCalls++},undefined,undefined,historicVersion,historicalState.resumeKey),/原任务已变化/)
  assert.equal(externalCalls,0)
  const receiptKey=(await inspectOld()).resumeKey
  const recovered=await resume(recovery,false,receiptKey)
  const fromReceipt=key=>load('@/lib/ads/report-import').manualArchiveState(db,'fixture','a',historicVersion,undefined,key)
  assert.equal((await fromReceipt(receiptKey)).reportVersion,recovered.saved.id)
  assert.equal((await fromReceipt(receiptKey)).receiptVersion,recovered.saved.id)
  const originalReceipt=await db.auditLog.findFirstOrThrow({where:{action:'RESUME_REPORT',entityId:cursor.id}})
  {
    const where={id:recovered.saved.id}
    const {rowCount}=await db.adReport.findUniqueOrThrow({where})
    let switched=false
    const concurrent=db.$extends({query:{auditLog:{async findUnique({args,query}){
      const result=await query(args)
      if(!switched&&result?.id===originalReceipt.id){
        await db.$transaction([
          db.auditLog.update({where:{id:originalReceipt.id},data:{action:'DETACHED'}}),
          db.adReport.update({where,data:{rowCount}})
        ])
        switched=true
      }
      return result
    }}}})
    await db.adReport.update({where,data:{rowCount:0}})
    try{
      const state=await load('@/lib/ads/report-import').manualArchiveState(concurrent,'fixture','a',historicVersion,undefined,receiptKey)
      assert.equal(switched,true)
      assert.equal(state.status,'unverified')
      assert.equal(state.receiptVersion,undefined)
      await assert.rejects(fromReceipt(receiptKey),/未找到原任务/)
    }finally{
      await db.adReport.update({where,data:{rowCount}})
      await db.auditLog.update({where:{id:originalReceipt.id},data:{action:originalReceipt.action}})
    }
    console.log('PASS manual archive single snapshot prevents mixed historical receipt')
  }
  const {reportVersion:originalVersion,...noVersion}=originalReceipt.details
  assert.equal(originalVersion,recovered.saved.id)
  for(const details of [noVersion,{...noVersion,created:true,empty:true},{...originalReceipt.details,empty:true},
    {...originalReceipt.details,created:'true'},{...originalReceipt.details,empty:'false'}]){
    await db.auditLog.update({where:{id:originalReceipt.id},data:{details}})
    await assert.rejects(fromReceipt(receiptKey),/原任务版本不符/)
  }
  await db.auditLog.update({where:{id:originalReceipt.id},data:{details:{...originalReceipt.details,reportVersion:'sp_'+'0'.repeat(64)}}})
  const invalidReceipt=await fromReceipt(receiptKey)
  assert.equal(invalidReceipt.status,'unverified')
  assert.equal(invalidReceipt.reportVersion,undefined)
  assert.equal(invalidReceipt.receiptVersion,undefined)
  assert.equal(invalidReceipt.receiptAction,undefined)
  await db.auditLog.update({where:{id:originalReceipt.id},data:{details:originalReceipt.details}})
  await assert.rejects(fromReceipt(historicalState.resumeKey),/未找到原任务/)
  assert.ok(recovered.saved.created)
  assert.equal(recovered.startDate,recovery.startDate)
  assert.equal(await db.auditLog.count({where:{action:'RESUME_REPORT',entityId:cursor.id}}),1)
  await assert.rejects(resume(recovery),/无可恢复/)
  assert.equal(resumePaths.length,4)
  assert.equal((await fromReceipt(receiptKey)).receiptAction,'created')
  const duplicate=await db.systemConfig.create({data:{key:cursor.key,value:expired}})
  const duplicateKey=(await inspectOld()).resumeKey
  const reusedCheckpoint=await resume(recovery,false,duplicateKey)
  assert.equal(reusedCheckpoint.saved.id,recovered.saved.id)
  assert.equal(reusedCheckpoint.saved.created,false)
  assert.equal((await fromReceipt(duplicateKey)).receiptAction,'reused')
  assert.equal(await db.auditLog.count({where:{action:'IMPORT',entityId:recovered.saved.id}}),1)
  assert.equal(await db.systemConfig.findUnique({where:{key:cursor.key}}),null)
  await db.auditLog.deleteMany({where:{action:'RESUME_REPORT',entityId:duplicate.id}})
  console.log('PASS duplicate checkpoint verified once')
  const oldEmpty={startDate:'2000-01-08',endDate:'2000-01-14'}
  const emptyCheckpoint=await db.systemConfig.create({data:{key:cursor.key,value:JSON.stringify({...oldEmpty,id:scope.reportId})}})
  const emptyRecovery={...oldEmpty,confirmResume:true}
  assert.equal((await resume(emptyRecovery,true)).empty,true)
  await assert.rejects(resume(emptyRecovery,true),/无可恢复/)
  const emptyAudit=await db.auditLog.findFirstOrThrow({where:{action:'RESUME_REPORT',entityId:emptyCheckpoint.id}})
  assert.deepEqual(emptyAudit.details,{accountId:'a',...oldEmpty,created:false,empty:true})
  console.log('PASS scoped schedule empty recovery audited exactly once')
  const fixtureAuditIds=await db.auditLog.findMany({select:{id:true}})
  const manualEmpty={startDate:'2000-01-15',endDate:'2000-01-21'}
  await db.systemConfig.create({data:{key:cursor.key,value:JSON.stringify({...manualEmpty,id:scope.reportId})}})
  const emptyKey=(await inspectOld()).resumeKey
  assert.ok(emptyKey)
  assert.equal((await resume(manualEmpty,true,emptyKey)).empty,true)
  const emptyReadback=await fromReceipt(emptyKey)
  assert.equal(emptyReadback.status,'empty')
  assert.equal(emptyReadback.reportVersion,undefined)
  assert.equal(emptyReadback.endDate,manualEmpty.endDate)
  const extraEvents=await db.auditLog.findMany({where:{id:{notIn:fixtureAuditIds.map(e=>e.id)}},select:{id:true,action:true}})
  assert.deepEqual(extraEvents.map(e=>e.action).sort(),['EMPTY_REPORT','RESUME_REPORT'])
  await db.auditLog.deleteMany({where:{id:{in:extraEvents.map(e=>e.id)}}})
  console.log('PASS manual receipt rejects missing version and accepts verified empty report')
  await db.systemConfig.create({data:{id:cursor.id,key:cursor.key,value:cursor.value}})
  const emptyImport=()=>load('@/lib/ads/report-import').importSearchReport(db,'fixture','a',async(url,opt)=>{
    const path=new URL(url).pathname
    if(path.endsWith('/'+scope.reportId))return Response.json({...issued,status:'COMPLETED',reportId:scope.reportId,url:'https://fixture.s3.amazonaws.com/sample'})
    if(path==='/sample')return new Response(require('zlib').gzipSync('[]'))
    return fixtureFetch(url,opt)
  })
  const beforeEmpty=await db.adReport.count()
  const priorEmptyCount=await db.auditLog.count({where:{action:'EMPTY_REPORT'}})
  assert.equal(priorEmptyCount,1)
  for(let run=0;run<2;run++){
    const empty=await emptyImport()
    assert.equal(empty.empty,true)
    assert.equal(empty.saved,undefined)
  }
  assert.equal(await db.auditLog.count({where:{action:'EMPTY_REPORT'}}),priorEmptyCount+1)
  assert.equal(await db.adReport.count(),beforeEmpty)
  assert.equal(await db.systemConfig.count({where:{key:cursor.key}}),0)
  await db.systemConfig.create({data:{id:cursor.id,key:cursor.key,value:cursor.value}})
  console.log('PASS empty report clears pending state without inventing rows or repeating audit')
  console.log('PASS explicit recovery polls original window only and audits once')
  await db.systemConfig.update({where:{id:cursor.id},data:{value:cursor.value}})
  console.log('PASS expired report checkpoint retained without submitting a new report')
  // 跨进程重建相同任务号，旧下载不能清理新断点或写入历史报告。
  const beforeReplace=await db.adReport.count()
  await assert.rejects(load('@/lib/ads/report-import').importSearchReport(db,'fixture','a',async(url,opt)=>{
    const path=new URL(url).pathname
    if(path.endsWith('/'+scope.reportId))
      return Response.json({...issued,status:'COMPLETED',reportId:scope.reportId,url:'https://fixture.s3.amazonaws.com/sample'})
    if(path==='/sample'){
      await db.systemConfig.delete({where:{id:cursor.id}})
      await db.systemConfig.create({data:{key:cursor.key,value:cursor.value}})
    }
    return fixtureFetch(url,opt)
  }),/断点已变化/)
  assert.equal(await db.adReport.count(),beforeReplace)
  assert.notEqual((await db.systemConfig.findUniqueOrThrow({where:{key:cursor.key}})).id,cursor.id)
  console.log('PASS replaced checkpoint rolls back stale report and preserves successor')
  const firstImport=await importSearchReport(db,'fixture','a',async(url,opt)=>{
    const path=new URL(url).pathname
    assert.notEqual(path,'/reporting/reports')
    if(path.endsWith('/'+scope.reportId)){
      assert.equal(opt.method,'GET')
      return Response.json({...issued,status:'COMPLETED',reportId:scope.reportId,url:'https://fixture.s3.amazonaws.com/sample'})
    }
    return fixtureFetch(url,opt)
  })
  assert.equal(await db.systemConfig.count({where:{key:cursor.key}}),0)
  console.log('PASS pending report recovered in fresh worker without resubmission')
  assert.equal(firstImport.saved.created,true)
  assert.equal((await sync()).saved.created,false)
  {
    const api=load('@/app/api/v1/ads/reports/archive/route')
    const oldMode=process.env.NODE_ENV,original=global.fetch
    const version=(await db.adAccount.findUniqueOrThrow({where:{id:'a'}})).updatedAt.toISOString()
    const manual=(patch={},origin='http://localhost:3001')=>api.POST(new NextRequest('http://localhost:3001/api/v1/ads/reports/archive',{
      method:'POST',headers:{host:'localhost:3001',origin,'content-type':'application/json'},body:JSON.stringify({accountId:'a',version,confirm:true,...patch})}))
    let calls=0
    try{
      global.fetch=(...args)=>{calls++;return fixtureFetch(...args)}
      process.env.NODE_ENV='production'
      assert.equal((await manual()).status,404)
      process.env.NODE_ENV='development'
      assert.equal((await manual({},'https://example.org')).status,403)
      assert.equal((await manual({confirm:false})).status,400)
      assert.equal((await manual({reportId:'x'})).status,400)
      assert.equal((await manual({resumeKey:'invalid'})).status,400)
      const peerKey='ads.sp.pending.'+require('crypto').createHash('sha256').update(JSON.stringify(['peer','a','42',version])).digest('hex')
      await db.user.create({data:{id:'peer',email:'peer@example.invalid',isApproved:true}})
      const peerWindow=load('@/lib/ads/live-report').reportWindow(new Date())
      await db.systemConfig.create({data:{key:peerKey,value:JSON.stringify({...peerWindow,id:scope.reportId})}})
      try{
        const before=calls
        const localRead=await api.GET(new NextRequest('http://localhost:3001/api/v1/ads/reports/archive?'+new URLSearchParams({accountId:'a',version}),{headers:{host:'localhost:3001'}}))
        const peerState=await localRead.json()
        assert.equal(peerState.peer,true)
        assert.match(peerState.message,/平台当前状态未核实/)
        assert.equal(peerState.continueKey,undefined)
        assert.equal(peerState.resumeKey,undefined)
        assert.ok(!JSON.stringify(peerState).includes(scope.reportId.slice(-6)))
        const blocked=await manual()
        assert.equal(blocked.status,409)
        const notice=(await blocked.json()).message
        assert.match(notice,/同期任务/)
        assert.ok(!notice.includes(scope.reportId.slice(-6)))
        const peerLive=await load('@/app/api/v1/ads/live/route').POST(new NextRequest('http://localhost/api/v1/ads/live',{
          method:'POST',headers:{host:'localhost',origin:'http://localhost','content-type':'application/json'},
          body:JSON.stringify({accountId:'a',accountVersion:version,action:'searchReport'})}))
        assert.equal(peerLive.status,409)
        assert.match((await peerLive.json()).message,/同期归档任务/)
        assert.equal(calls,before)
        console.log('PASS same account peer request suppressed without exposing report ID')
      }finally{
        await db.systemConfig.delete({where:{key:peerKey}})
        await db.user.delete({where:{id:'peer'}})
      }
      const staleResume=await manual({resumeKey:historicalState.resumeKey})
      assert.equal(staleResume.status,409)
      assert.match((await staleResume.json()).message,/原任务已变化/)
      assert.equal((await manual({version:new Date(0).toISOString()})).status,409)
      assert.equal(calls,0)
      const result=await manual()
      assert.equal(result.status,200)
      const savedResult=await result.json()
      assert.match(savedResult.message,/未重复导入/)
      assert.equal(savedResult.reportVersion,firstImport.saved.id)
      const priorCalls=calls
      const check=(v=version,suffix='')=>api.GET(new NextRequest('http://localhost:3001/api/v1/ads/reports/archive?'+new URLSearchParams({accountId:'a',version:v})+suffix,{headers:{host:'localhost:3001'}}))
      const conflictedReceipt=await (await check()).json()
      assert.match(conflictedReceipt.message,/空报告和归档并存/)
      assert.equal(conflictedReceipt.issue,'conflict')
      assert.equal(conflictedReceipt.reportVersion,undefined)
      const priorWindow=load('@/lib/ads/live-report').reportWindow(new Date(),true)
      const earlier='&endDate='+priorWindow.endDate
      assert.ok((await (await check(version,earlier)).json()).message.startsWith(priorWindow.startDate))
      assert.equal((await check(version,earlier+earlier)).status,400)
      assert.equal((await check(version,'&endDate=2000-01-01')).status,409)
      const earlierEmpty=await db.auditLog.findMany({where:{action:'EMPTY_REPORT',userId:'fixture'}})
      await db.auditLog.deleteMany({where:{id:{in:earlierEmpty.map(e=>e.id)}}})
      try{
        const verifiedResult=await (await check()).json()
        assert.match(verifiedResult.message,/核对通过/)
        assert.equal(verifiedResult.reportVersion,savedResult.reportVersion)
      }finally{await db.auditLog.createMany({data:earlierEmpty})}
      assert.equal((await check(new Date(0).toISOString())).status,403)
      assert.equal(calls,priorCalls)
      assert.ok(calls>0)
      const delayKey=cursor.key.replace('ads.sp.pending.','ads.sp.delay.')
      global.fetch=async(url,options)=>{
        calls++
        if(new URL(url).pathname==='/reporting/reports')return new Response(null,{status:429,headers:{'Retry-After':'3000000'}})
        return fixtureFetch(url,options)
      }
      const throttle=await load('@/lib/ads/report-import').importSearchReport(db,'fixture','a',global.fetch,undefined,undefined,version)
      assert.equal(throttle.state,'throttled')
      const count=calls
      assert.ok((await (await check()).json()).retrySeconds>2999900)
      const cooldown=await manual()
      assert.equal(cooldown.status,202)
      assert.match((await cooldown.json()).message,/本次未访问亚马逊/)
      assert.equal(calls,count)
      await db.systemConfig.update({where:{key:delayKey},data:{updatedAt:new Date(Date.now()-3000010000)}})
      global.fetch=fixtureFetch
      assert.equal((await manual()).status,200)
      assert.equal(await db.systemConfig.count({where:{key:delayKey}}),0)
      console.log('PASS manual throttle survives process restart, blocks remote calls and clears after expiry')
      const leaseWhere={key:{startsWith:'ads.sp.manual.'}}
      for(const takeover of [false,true]){
        const entered=Promise.withResolvers(),resume=Promise.withResolvers()
        let calls=0
        global.fetch=async(url,options)=>{
          if(++calls===1){entered.resolve();await resume.promise}
          return fixtureFetch(url,options)
        }
        const first=manual()
        await entered.promise
        try{
          assert.equal((await (await check()).json()).busy,true)
          const second=await manual()
          assert.equal(second.status,409)
          assert.match((await second.json()).message,/正在归档/)
          assert.equal(calls,1)
          const lease=await db.systemConfig.findFirstOrThrow({where:leaseWhere})
          if(takeover)await db.systemConfig.update({where:{id:lease.id},data:{value:'replacement'}})
        }finally{resume.resolve()}
        assert.equal((await first).status,takeover?409:200)
        if(takeover){
          assert.equal(calls,1)
          assert.equal((await db.systemConfig.findFirstOrThrow({where:leaseWhere})).value,'replacement')
          await db.systemConfig.updateMany({where:leaseWhere,data:{updatedAt:new Date(Date.now()-301000)}})
          assert.equal((await manual()).status,200)
        }
        assert.equal(await db.systemConfig.count({where:leaseWhere}),0)
      }
      let downloads=0
      const reportCount=await db.adReport.count()
      global.fetch=async(url,options)=>{
        if(new URL(url).pathname==='/sample'&&++downloads===1){
          // 接管发生在旧任务获取下载响应之后、归档事务之前。
          await db.systemConfig.updateMany({where:leaseWhere,data:{value:'new-worker'}})
          return new Response(require('zlib').gzipSync(JSON.stringify([{...raw[0],searchTerm:'obsolete download'}])))
        }
        return fixtureFetch(url,options)
      }
      assert.equal((await manual()).status,409)
      assert.equal(downloads,1)
      assert.equal(await db.adReport.count(),reportCount)
      assert.equal((await db.systemConfig.findFirstOrThrow({where:leaseWhere})).value,'new-worker')
      await db.systemConfig.updateMany({where:leaseWhere,data:{updatedAt:new Date(Date.now()-301000)}})
      const retried=await manual()
      assert.equal(retried.status,200)
      assert.equal(downloads,2)
      assert.match((await retried.json()).message,/未重复导入/)
      assert.equal(await db.adReport.count(),reportCount)
      let requests=0,polls=0
      global.fetch=async(url,opt)=>{
        const path=new URL(url).pathname
        if(path==='/reporting/reports'){
          requests++
          return Response.json({detail:'duplicate '+scope.reportId},{status:425})
        }
        if(path==='/reporting/reports/'+scope.reportId){
          polls++
          assert.equal(opt.method,'GET')
          if(polls===1){
            await db.systemConfig.updateMany({where:leaseWhere,data:{value:'next-poller'}})
            return new Response(null,{status:404})
          }
          return Response.json({...issued,status:'COMPLETED',reportId:scope.reportId,url:'https://fixture.s3.amazonaws.com/sample'})
        }
        return fixtureFetch(url,opt)
      }
      assert.equal((await manual()).status,202)
      const checkpoint=await db.systemConfig.findUniqueOrThrow({where:{key:cursor.key}})
      assert.equal(JSON.parse(checkpoint.value).id,scope.reportId)
      const online=()=>load('@/app/api/v1/ads/live/route').POST(new NextRequest('http://localhost/api/v1/ads/live',{
        method:'POST',headers:{host:'localhost',origin:'http://localhost','content-type':'application/json'},
        body:JSON.stringify({accountId:'a',accountVersion:version,action:'searchReport'})}))
      const waitingOnline=await (await online()).json()
      assert.equal(waitingOnline.status,'pending')
      assert.equal(waitingOnline.platformReceipt.reportSuffix,scope.reportId.slice(-6))
      assert.equal(requests,1)
      assert.equal(polls,0)
      const scopeCount=await db.permission.count({where:{code:'ads:account:a'}})
      const {continueKey,message:pendingMessage,accountScope}=await (await check()).json()
      const expectedScope=await load('@/lib/ads/account-permission').accountPermission(db,'a',version,'inspect')
      assert.equal(accountScope,expectedScope)
      assert.equal(await db.permission.count({where:{code:'ads:account:a'}}),scopeCount)
      console.log('PASS archive permission catalogue read only')
      assert.match(pendingMessage,/本人有待续查记录，平台当前状态未核实/)
      assert.match(pendingMessage,/ERP 首次记录（北京时间）.*上次等待记录.*等待生成/)
      assert.ok(pendingMessage.includes('亚马逊报告编号尾号 '+scope.reportId.slice(-6)))
      assert.ok(!pendingMessage.includes(scope.reportId))
      const otherWindow=await (await check(version,earlier)).json()
      assert.equal(otherWindow.continueKey,undefined)
      assert.doesNotMatch(otherWindow.message,/首次记录|上次等待记录/)
      assert.match(continueKey,/^[a-f0-9]{64}$/)
      assert.equal((await manual({continueKey,resumeKey:continueKey})).status,400)
      assert.equal((await manual({continueKey:'f'.repeat(64)})).status,409)
      assert.equal(polls,0)
      await db.systemConfig.update({where:{key:delayKey},data:{updatedAt:new Date(0)}})
      const originalPoll=global.fetch
      const inspect=key=>manual({action:'inspect',key,confirm:undefined})
      assert.equal((await inspect('c'.repeat(64))).status,409)
      let inspections=0
      global.fetch=async(url,opts)=>{
        if(new URL(url).pathname==='/reporting/reports/'+scope.reportId){
          assert.equal(opts.method,'GET')
          inspections++
          return Response.json({...JSON.parse(checkpoint.value),configuration:{timeUnit:'SUMMARY',reportTypeId:'spSearchTerm',adProduct:'SPONSORED_PRODUCTS'},
            reportId:scope.reportId,status:'COMPLETED',url:'private-url'})
        }
        return originalPoll(url,opts)
      }
      const inspected=await inspect(continueKey)
      assert.equal(inspected.status,200)
      const responseBody=await inspected.json()
      assert.equal(responseBody.platformState,'COMPLETED')
      const checkedMessage=responseBody.message
      assert.match(checkedMessage,/已生成/)
      assert.ok(!checkedMessage.includes(scope.reportId)&&!checkedMessage.includes('private-url'))
      assert.equal((await inspect(continueKey)).status,429)
      assert.equal(inspections,1)
      assert.equal(requests,1)
      assert.deepEqual(await db.systemConfig.findUniqueOrThrow({where:{key:cursor.key}}),checkpoint)
      global.fetch=async(url,opts)=>new URL(url).pathname==='/reporting/reports/'+scope.reportId?new Response(null,{status:404}):originalPoll(url,opts)
      const recheck=load('@/app/api/v1/ads/reports/archive/route').POST
      const missing=await recheck(new NextRequest('http://localhost:3001/api/v1/ads/reports/archive',{method:'POST',headers:{host:'localhost:3001',origin:'http://localhost:3001','content-type':'application/json'},
        body:JSON.stringify({accountId:'a',version,action:'inspect',key:continueKey})}))
      assert.equal((await missing.json()).platformState,'NOT_FOUND')
      assert.deepEqual(await db.systemConfig.findUniqueOrThrow({where:{key:cursor.key}}),checkpoint)
      assert.equal(requests,1)
      global.fetch=originalPoll
      console.log('PASS metadata inspection pins original ID, redacts response and never creates or downloads')
      let onlinePolls=0
      try{
        global.fetch=async(url,opt)=>{
          if(new URL(url).pathname==='/reporting/reports/'+scope.reportId){
            onlinePolls++
            assert.equal(opt.method,'GET')
            return Response.json({...issued,reportId:scope.reportId,status:'PROCESSING'})
          }
          return originalPoll(url,opt)
        }
        assert.equal((await (await online()).json()).state,'processing')
        assert.equal(onlinePolls,1)
        assert.equal(requests,1)
        assert.deepEqual(await db.systemConfig.findUniqueOrThrow({where:{key:cursor.key}}),checkpoint)
      }finally{global.fetch=originalPoll}
      console.log('PASS online view respects archive cooldown and polls original ID without consuming it')
      assert.equal((await manual()).status,409)
      assert.equal((await db.systemConfig.findUniqueOrThrow({where:{key:cursor.key}})).id,checkpoint.id)
      await db.systemConfig.updateMany({where:leaseWhere,data:{updatedAt:new Date(0)}})
      assert.equal((await manual({continueKey})).status,200)
      assert.equal((await manual({continueKey})).status,409)
      console.log('PASS pinned pending report prevents resubmission after completion')
      assert.equal(requests,1)
      assert.equal(polls,2)
      assert.equal(await db.systemConfig.count({where:{key:{in:[cursor.key,delayKey]}}}),0)
      console.log('PASS late 404 after takeover preserves 425 checkpoint and successor resumes via GET')
      console.log('PASS manual successor never reuses a download from a displaced lease')
      console.log('PASS manual archive excludes concurrent requests, fences replacement and reclaims expired lease')
    }finally{
      global.fetch=original
      if(oldMode===undefined)delete process.env.NODE_ENV
      else process.env.NODE_ENV=oldMode
    }
  }
  assert.equal(await db.auditLog.count({where:{entityId:firstImport.saved.id,action:'IMPORT'}}),1)
  await db.rolePermission.deleteMany({where:{roleId:'editor',permissionId:'manage'}})
  await assert.rejects(sync(),/归档权限/)
  const {saveTermReceipts}=load('@/lib/ads/term-receipt')
  const receipt={row:0,decision:'继续观察',outcome:'保留观察'}
  const record=(batch=[receipt],account='a',report=firstImport.saved.id)=>saveTermReceipts(db,'fixture',account,report,batch)
  const receiptApi=load('@/app/api/v1/ads/term-receipts/route')
  const readBody={action:'READ',accountId:'a',reportId:firstImport.saved.id,page:1}
  const callReceipt=(body=readBody,origin='http://localhost:3001')=>receiptApi.POST(new NextRequest('http://localhost:3001/api/v1/ads/term-receipts',{
    method:'POST',headers:{host:'localhost:3001',origin,'content-type':'application/json'},body:JSON.stringify(body)}))
  delete process.env.ADS_TERM_RECEIPTS_DEV
  assert.equal((await callReceipt()).status,404)
  process.env.ADS_TERM_RECEIPTS_DEV='1'
  assert.equal((await callReceipt({...readBody,filter:'invalid'})).status,400)
  assert.equal((await callReceipt(readBody,'http://example.invalid')).status,403)
  assert.equal((await callReceipt({...readBody,actor:'fixture'})).status,400)
  const deniedRead=await callReceipt()
  assert.equal(deniedRead.status,403)
  assert.deepEqual(await deniedRead.json(),{})
  await assert.rejects(record(),/权限/)
  await db.rolePermission.create({data:{roleId:'editor',permissionId:'manage'}})
  await assert.rejects(record([receipt],'other'))
  await assert.rejects(record([receipt],'a',snapshot.id),/可信归档/)
  await assert.rejects(record([receipt,{...receipt,row:1}]),/无效回执/)
  assert.equal(await db.auditLog.count({where:{entityType:'AdTermReceipt'}}),0)
  const beforeReceipt=(await (await callReceipt()).json()).data
  assert.equal(beforeReceipt.items[0].receipt,null)
  assert.equal(beforeReceipt.items[0].term,'from API')
  assert.equal(beforeReceipt.items[0].sourceName,'Campaign A / Group A')
  assert.doesNotMatch(JSON.stringify(beforeReceipt),/campaignId|adGroupId|9007199254740993/)
  const writeBody={action:'RECORD',accountId:'a',reportId:firstImport.saved.id,entries:[receipt]}
  assert.equal((await callReceipt({...writeBody,confirm:true})).status,400)
  writeBody.sourceVersion=beforeReceipt.sourceVersion
  assert.equal((await callReceipt(writeBody)).status,400)
  assert.equal((await callReceipt({...readBody,reportId:snapshot.id})).status,422)
  assert.equal((await callReceipt({...readBody,group:1})).status,200)
  assert.equal((await callReceipt({...readBody,group:2})).status,409)
  assert.equal((await callReceipt({...writeBody,confirm:true,group:2})).status,409)
  for(const query of [' campaign A ','GROUP A','from api']){
    const found=(await (await callReceipt({...readBody,query})).json()).data
    assert.equal(found.counts.pending,1)
  }
  assert.equal((await callReceipt({...readBody,query:'a'.repeat(121)})).status,400)
  const verify={...writeBody,sourceVersion:undefined,action:'VERIFY',operation:'RECORD'}
  assert.equal((await callReceipt(verify)).status,409)
  assert.equal(await db.auditLog.count({where:{entityType:'AdTermReceipt'}}),0)
  {
    const proof=await db.auditLog.findFirstOrThrow({where:{action:'IMPORT',entityId:firstImport.saved.id}})
    let invalidated=false
    const racing=db.$extends({query:{auditLog:{async create({args,query}){
      const result=await query(args)
      if(!invalidated&&args.data.entityType==='AdTermReceipt'){
        await db.auditLog.update({where:{id:proof.id},data:{details:{...proof.details,rowCount:0}}})
        invalidated=true
      }
      return result
    }}}})
    try{
      await assert.rejects(saveTermReceipts(racing,'fixture','a',firstImport.saved.id,[receipt]),
        /缺少可信归档/)
      assert.equal(invalidated,true)
      assert.equal(await db.auditLog.count({where:{entityType:'AdTermReceipt'}}),0)
    }finally{
      await db.auditLog.update({where:{id:proof.id},data:{details:proof.details}})
    }
    console.log('PASS changed import evidence rolls back in-flight manual receipt')
  }
  const parallel=await Promise.all([record(),record()])
  assert.deepEqual((await (await callReceipt(verify)).json()).data,{verified:1})
  const savedLog=await db.auditLog.findFirstOrThrow({where:{entityType:'AdTermReceipt'}})
  await db.auditLog.update({where:{id:savedLog.id},data:{entityType:'Other'}})
  assert.equal((await callReceipt(verify)).status,409)
  await db.auditLog.update({where:{id:savedLog.id},data:{entityType:'AdTermReceipt',userId:null}})
  assert.equal((await callReceipt(verify)).status,409)
  await db.auditLog.update({where:{id:savedLog.id},data:{userId:savedLog.userId}})
  assert.equal((await callReceipt({...verify,group:2})).status,409)
  assert.equal((await callReceipt({...verify,entries:[{...receipt,decision:'暂不处理'}]})).status,409)
  assert.equal((await callReceipt({...verify,confirm:true})).status,400)
  assert.deepEqual(parallel.map(r=>r.created).sort(),[0,1])
  assert.deepEqual(await record(),{created:0,total:1})
  assert.equal((await (await callReceipt({...writeBody,confirm:true})).json()).data.created,0)
  assert.equal((await (await callReceipt()).json()).data.items[0].receipt.outcome,'保留观察')
  delete process.env.ADS_TERM_RECEIPTS_DEV
  await assert.rejects(record([{...receipt,decision:'暂不处理'}]),/不同回执/)
  assert.equal((await db.auditLog.deleteMany({where:{entityType:'AdTermReceipt'}})).count,1)
  const repeated=await archive([...Array.from({length:51},(_,i)=>({...raw[0],campaignName:'Campaign',adGroupName:i?'Group X':'Group Y'})),{...raw[0],adGroupId:'3'}])
  const proofForRepeated=await fixtureImport(repeated.id)
  const {readTermReceipts}=load('@/lib/ads/term-receipt')
  for(const patch of [{accountId:'other'},{source:'MANUAL_UPLOAD'},{rowCount:0},{startDate:'2000-01-01'},{endDate:'2000-01-07'}]){
    await db.auditLog.update({where:{id:proofForRepeated.id},data:{details:{...proofForRepeated.details,...patch}}})
    await assert.rejects(readTermReceipts(db,'fixture','a',repeated.id),/缺少可信归档/)
    const blockedTerms=await terms(repeated.id,'a&coverage=1')
    assert.equal(blockedTerms.status,422)
    assert.deepEqual(await blockedTerms.json(),{})
    assert.equal(await load('@/lib/ads/report-archive').archiveStatus(db,scope,repeated.id),'unverified')
  }
  await db.auditLog.update({where:{id:proofForRepeated.id},data:{details:proofForRepeated.details}})
  assert.equal((await terms(repeated.id,'a')).status,200)
  assert.equal(await load('@/lib/ads/report-archive').archiveStatus(db,scope,repeated.id),'verified')
  console.log('PASS import evidence must match account, source, dates and row count')
  {
    let invalidated=false
    const changed=db.$extends({query:{auditLog:{async findMany({args,query}){
      const result=await query(args)
      if(!invalidated&&args.where.id?.in){
        await db.auditLog.update({where:{id:proofForRepeated.id},data:{details:{...proofForRepeated.details,rowCount:0}}})
        invalidated=true
      }
      return result
    }}}})
    try{
      await assert.rejects(readTermReceipts(changed,'fixture','a',repeated.id),/缺少可信归档/)
      assert.equal(invalidated,true)
    }finally{
      await db.auditLog.update({where:{id:proofForRepeated.id},data:{details:proofForRepeated.details}})
    }
    console.log('PASS invalidated import during receipt lookup blocks delivery')
  }
  const grouped=await readTermReceipts(db,'fixture','a',repeated.id)
  assert.equal(grouped.total,2)
  assert.equal(grouped.items[0].sourceName,null)
  for(const query of ['Group X','Group Y']){
    const ambiguous=await readTermReceipts(db,'fixture','a',repeated.id,1,undefined,'all',undefined,undefined,query)
    assert.equal(ambiguous.total,0)
  }
  console.log('PASS ambiguous source excluded from label search')
  assert.deepEqual(grouped.sources.map(s=>s.ordinal),[1,2])
  assert.deepEqual(grouped.items.map(r=>r.ordinal),[1,2])
  const narrowed=await readTermReceipts(db,'fixture','a',repeated.id,1,2)
  assert.deepEqual(narrowed.sources,grouped.sources)
  assert.equal(grouped.items[1].termSources,2)
  assert.deepEqual(narrowed.items,[{...grouped.items[1],termSources:1,orderedSources:1}])
  assert.equal(narrowed.summary.spend,1)
  assert.deepEqual(grouped.items.map(r=>[r.lines,r.spend,r.orders,r.acos]),[[51,51,51,50],[1,1,1,50]])
  const criteria={target:40,minimum:20,confirmed:true}
  const rated={...receipt,row:grouped.items[0].row,criteria}
  process.env.ADS_TERM_RECEIPTS_DEV='1'
  const oneGroup={action:'EXPORT',accountId:'a',reportId:repeated.id,group:2,version:narrowed.version}
  assert.equal((await callReceipt({...oneGroup,group:1})).status,409)
  const groupCsv=await callReceipt(oneGroup)
  assert.equal(groupCsv.status,200)
  const groupRows=(await groupCsv.text()).split('\r\n')
  assert.equal(groupRows.length,2)
  assert.equal(groupRows[0].split(',')[11],'"报告内广告组序号"')
  assert.equal(groupRows[1].split(',')[11],'"2"')
  console.log('PASS group export and switched scope rejection')
  const scored={...writeBody,sourceVersion:grouped.sourceVersion,reportId:repeated.id,entries:[rated],confirm:true}
  assert.equal((await callReceipt({...scored,entries:[{...rated,criteria:{...criteria,status:'达标候选'}}]})).status,400)
  assert.equal((await callReceipt({...scored,entries:[{...rated,criteria:{...criteria,confirmed:false}}]})).status,400)
  assert.equal((await callReceipt({...scored,group:2})).status,409)
  assert.equal((await callReceipt(scored)).status,200)
  assert.equal((await callReceipt({...scored,entries:[{...rated,criteria:{...criteria,target:60}}]})).status,409)
  delete process.env.ADS_TERM_RECEIPTS_DEV
  const done=await readTermReceipts(db,'fixture','a',repeated.id)
  assert.deepEqual(done.items.map(r=>!!r.receipt),[true,false])
  const basis={target:40,minimum:20,status:'超目标',version:1,hint:'检查来源出价与利润，再评估降价',difference:null}
  assert.deepEqual(done.items[0].receipt.basis,basis)
  const recordLog=await db.auditLog.findFirstOrThrow({where:{entityType:'AdTermReceipt'}})
  const {evidence,...legacy}=recordLog.details
  const replaceDetails=details=>db.auditLog.update({where:{id:recordLog.id},data:{details}})
  await replaceDetails({...legacy,evidence:{...evidence,hint:'altered'}})
  await assert.rejects(readTermReceipts(db,'fixture','a',repeated.id),/复核依据不一致/)
  await assert.rejects(record([rated],'a',repeated.id),/不同回执/)
  await replaceDetails(legacy)
  const older=(await readTermReceipts(db,'fixture','a',repeated.id)).items[0].receipt
  assert.equal(older.basis.target,40)
  assert.equal(older.basis.hint,undefined)
  await replaceDetails(recordLog.details)
  console.log('PASS versioned manual evidence and legacy receipts without invented advice')
  console.log('PASS archived grouped signal uses original thresholds and rejects changed receipt basis')
  const mixedRows=[{...raw[0],searchTerm:'CONVERTED',adGroupId:'3',cost:0.12,purchases7d:0,sales7d:0},
    {...raw[0],searchTerm:'converted',cost:0.23}]
  const mixedOrders=await archive(mixedRows)
  await fixtureImport(mixedOrders.id)
  const originalTag=(await db.adReport.findUniqueOrThrow({where:{id:mixedOrders.id}})).consistencyCheck
  await db.adReport.update({where:{id:mixedOrders.id},data:{consistencyCheck:{...originalTag,profileTag:'0'.repeat(64)}}})
  assert.equal(await load('@/lib/ads/report-archive').archiveStatus(db,scope,mixedOrders.id),'unverified')
  assert.equal((await terms(mixedOrders.id,'a')).status,422)
  await assert.rejects(readTermReceipts(db,'fixture','a',mixedOrders.id),/归档账户标记冲突/)
  await assert.rejects(record([receipt],'a',mixedOrders.id),/归档账户标记冲突/)
  await assert.rejects(archive(mixedRows),/归档账户标记冲突/)
  const {profileTag:omitted,...legacyCheck}=originalTag
  for(const profileTag of [null,'',42,'broken']){
    await db.adReport.update({where:{id:mixedOrders.id},data:{consistencyCheck:{...legacyCheck,profileTag}}})
    await assert.rejects(archive(mixedRows),/归档账户标记损坏/)
    assert.equal((await terms(mixedOrders.id,'a')).status,422)
  }
  await db.adReport.update({where:{id:mixedOrders.id},data:{consistencyCheck:legacyCheck}})
  const legacyReuse=await archive([...mixedRows].reverse(),{reportId:require('crypto').randomUUID()})
  assert.deepEqual(legacyReuse,{id:mixedOrders.id,created:false})
  assert.equal(await load('@/lib/ads/report-archive').archiveStatus(db,scope,mixedOrders.id),'verified')
  assert.equal((await terms(mixedOrders.id,'a')).status,200)
  assert.equal((await readTermReceipts(db,'fixture','a',mixedOrders.id)).total,2)
  assert.equal(await db.auditLog.count({where:{entityId:mixedOrders.id,action:'IMPORT'}}),1)
  assert.deepEqual((await db.adReport.findUniqueOrThrow({where:{id:mixedOrders.id}})).consistencyCheck,legacyCheck)
  await db.adReport.update({where:{id:mixedOrders.id},data:{consistencyCheck:originalTag}})
  console.log('PASS legacy marker-free reuse and damaged marker rejection')
  console.log('PASS conflicting archive marker blocks evidence, terms and receipts')
  const mix=await readTermReceipts(db,'fixture','a',mixedOrders.id)
  assert.equal(mix.summary.distinctTerms,1)
  assert.ok(mix.items.every(r=>r.termSources===2&&r.orderedSources===1))
  const onlyZero=await readTermReceipts(db,'fixture','a',mixedOrders.id,1,undefined,'all',undefined,undefined,'',undefined,'花费降序',{zeroOrders:true})
  assert.equal(onlyZero.total,1)
  assert.equal(onlyZero.items[0].orderedSources,0)
  assert.equal(onlyZero.items[0].otherGroupConverted,true)
  const isolated=await readTermReceipts(db,'fixture','a',mixedOrders.id,1,onlyZero.items[0].ordinal)
  assert.equal(isolated.items[0].otherGroupConverted,false)
  assert.equal(mix.summary.zeroOrderCount,1)
  assert.equal(mix.summary.zeroOrderSpend,0.12)
  const mixedCsv=load('@/lib/ads/term-receipt').receiptCsv(mix).split('\r\n')
  assert.ok(mixedCsv[1].includes('"1","0.12","2","0.35"'))
  assert.ok(mixedCsv[2].endsWith('"","","","","","","",""'))
  assert.deepEqual(mix.backlog.pending,{spend:0.35,zeroOrderSpend:0.12})
  const converted=await readTermReceipts(db,'fixture','a',mixedOrders.id,1,mix.items.find(r=>r.orders===1).ordinal,'all',undefined,undefined,'converted')
  assert.equal(converted.items[0].termSources,1)
  assert.equal(converted.summary.zeroOrderSpend,0)
  assert.deepEqual(converted.backlog.pending,{spend:0.23,zeroOrderSpend:0})
  assert.equal((await db.auditLog.deleteMany({where:{entityType:'AdReport',entityId:mixedOrders.id,action:'IMPORT'}})).count,1)
  await db.adReport.delete({where:{id:mixedOrders.id}})
  console.log('PASS scoped zero-order backlog spend')
  const spanning=await archive([{...raw[0],searchTerm:'same',cost:75,purchases7d:0,sales7d:0},
    ...Array.from({length:50},(_,i)=>({...raw[0],searchTerm:'other-'+i,cost:i+2,purchases7d:0,sales7d:0})),
    {...raw[0],searchTerm:'SAME',adGroupId:'4',cost:1}])
  await fixtureImport(spanning.id)
  const front=await readTermReceipts(db,'fixture','a',spanning.id)
  const back=await readTermReceipts(db,'fixture','a',spanning.id,2)
  assert.equal(front.items[0].otherGroupConverted,true)
  assert.equal(back.items.at(-1).otherGroupConverted,false)
  assert.equal(back.items.at(-1).termSources,2)
  assert.equal(back.summary.conflictCount,1)
  assert.equal(back.summary.conflictSpend,75)
  assert.deepEqual(front.summary,back.summary)
  process.env.ADS_TERM_RECEIPTS_DEV='1'
  assert.equal(back.counts.crossGroup,1)
  const riskScope={accountId:'a',reportId:spanning.id,filter:'crossGroup'}
  const riskResult=await callReceipt({...riskScope,action:'READ',page:1})
  assert.equal(riskResult.status,200)
  const risk=(await riskResult.json()).data
  assert.equal(risk.total,1)
  assert.equal(risk.summary.spend,75)
  assert.equal(risk.items[0].otherGroupConverted,true)
  assert.equal((await callReceipt({...riskScope,action:'EXPORT',version:back.version})).status,409)
  const riskCsv=await callReceipt({...riskScope,action:'EXPORT',version:risk.version})
  assert.equal(riskCsv.status,200)
  assert.equal((await riskCsv.text()).split('\r\n').length,2)
  const crossFile=await callReceipt({action:'EXPORT',accountId:'a',reportId:spanning.id,version:back.version})
  assert.equal(crossFile.status,200)
  const lines=(await crossFile.text()).split('\r\n')
  assert.equal(lines.length,53)
  assert.ok(lines[1].includes('"是","2","1","1","75","51"'))
  assert.ok(lines.at(-1).includes('"","2","1","","",""'))
  await db.auditLog.deleteMany({where:{entityType:'AdReport',entityId:spanning.id,action:'IMPORT'}})
  await db.adReport.delete({where:{id:spanning.id}})
  console.log('PASS cross-page group conversion warning and CSV')
  const many=await archive(Array.from({length:52},(_,i)=>({...raw[0],searchTerm:'cross-page-'+i,cost:i+1})))
  await fixtureImport(many.id)
  const filtered=(filter,page=1)=>readTermReceipts(db,'fixture','a',many.id,page,undefined,filter)
  const beforeRevision=await filtered('pending',2)
  await archive([{...raw[0],searchTerm:'isolated revision'}])
  const last=await filtered('pending',2)
  assert.equal(last.context.otherVersions,beforeRevision.context.otherVersions+1)
  assert.notEqual(last.version,beforeRevision.version)
  assert.notEqual(last.sourceVersion,beforeRevision.sourceVersion)
  assert.equal((await callReceipt({...writeBody,confirm:true,reportId:many.id,sourceVersion:beforeRevision.sourceVersion})).status,412)
  assert.equal((await filtered('pending',2)).total,52)
  assert.deepEqual(last.items,beforeRevision.items)
  const exportAll={action:'EXPORT',accountId:'a',reportId:many.id,filter:'pending',version:last.version}
  assert.equal((await callReceipt({...exportAll,version:beforeRevision.version})).status,409)
  const duplicateRevision=await archive([{...raw[0],searchTerm:'isolated revision'}])
  assert.equal(duplicateRevision.created,false)
  assert.equal((await filtered('pending',2)).version,last.version)
  console.log('PASS same-window revision expires export, duplicate preserves version and historical selection')
  const exactRequest={action:'READ',accountId:'a',reportId:many.id,filter:'pending',page:1,query:' CROSS-PAGE-1 ',exact:true}
  assert.equal((await callReceipt({...exactRequest,query:' '})).status,400)
  assert.equal((await callReceipt({...exactRequest,query:'a'.repeat(512)})).status,200)
  assert.equal((await callReceipt({...exactRequest,query:'a'.repeat(513)})).status,400)
  const narrow=(await (await callReceipt(exactRequest)).json()).data
  const broad=(await (await callReceipt({...exactRequest,exact:false})).json()).data
  assert.equal(narrow.total,1)
  assert.equal(narrow.summary.spend,2)
  assert.equal(broad.total,11)
  const exportExact={...exportAll,version:narrow.version,query:exactRequest.query,exact:true}
  assert.equal((await callReceipt({...exportExact,exact:false})).status,409)
  const exactFile=await (await callReceipt(exportExact)).text()
  assert.equal(exactFile.split('\r\n').length,2)
  assert.match(exactFile,/搜索词精确/)
  assert.doesNotMatch(exactFile,/cross-page-10/i)
  console.log('PASS exact archived term scope, query trim and export version isolation')
  const ascending={...exportAll,sort:'花费升序'}
  assert.equal((await callReceipt(ascending)).status,409)
  assert.equal((await callReceipt({...ascending,sort:'unsupported'})).status,400)
  const ascLast=await readTermReceipts(db,'fixture','a',many.id,2,undefined,'pending',undefined,undefined,'',undefined,'花费升序')
  assert.deepEqual(ascLast.items.map(r=>r.spend),[51,52])
  assert.deepEqual(ascLast.summary,last.summary)
  const ascExport=await callReceipt({...ascending,version:ascLast.version})
  assert.equal(ascExport.status,200)
  const [ascHeader,...ascRows]=(await ascExport.text()).split('\r\n')
  const sortColumn=ascHeader.split(',').indexOf('"排序"')
  assert.ok(sortColumn>=0)
  assert.equal(ascRows.length,52)
  ascRows.forEach((row,i)=>{
    assert.ok(row.includes('"cross-page-'+i+'"'))
    assert.equal(row.split(',')[sortColumn],'"花费升序"')
  })
  console.log('PASS receipt sort across pages and versioned export')
  const performance={minSpend:50,minClicks:4}
  const matched=await readTermReceipts(db,'fixture','a',many.id,1,undefined,'pending',undefined,undefined,'',undefined,'花费降序',performance)
  assert.equal(matched.total,3)
  assert.equal(matched.summary.spend,153)
  const restricted={...exportAll,performance,version:matched.version}
  const capped={...performance,maxAcos:2500}
  const cappedResult=await readTermReceipts(db,'fixture','a',many.id,1,undefined,'pending',undefined,undefined,'',undefined,'花费降序',capped)
  assert.equal(cappedResult.total,1)
  assert.equal(cappedResult.summary.spend,50)
  assert.equal((await callReceipt({...restricted,performance:capped})).status,409)
  assert.equal((await callReceipt({...restricted,performance:{maxAcos:-1}})).status,400)
  const capCsv=await callReceipt({...restricted,performance:capped,version:cappedResult.version})
  assert.equal(capCsv.status,200)
  assert.ok((await capCsv.text()).includes('"2500","上限以内","花费降序"'))
  const above={...capped,mode:'above'}
  const over=await readTermReceipts(db,'fixture','a',many.id,1,undefined,'pending',undefined,undefined,'',undefined,'花费降序',above)
  assert.equal(over.total,2)
  assert.equal(over.summary.spend,103)
  for(const performance of [{mode:'above'},{mode:'waste',maxAcos:20}]){
    assert.equal((await callReceipt({...restricted,performance})).status,400)
  }
  assert.equal((await callReceipt({...restricted,performance:above,version:cappedResult.version})).status,409)
  assert.ok((await (await callReceipt({...restricted,performance:above,version:over.version})).text()).includes('"超过上限"'))
  console.log('PASS ACoS cap and CSV scope')
  assert.equal((await callReceipt({...restricted,performance:{minSpend:50}})).status,409)
  assert.equal((await callReceipt({...restricted,performance:{minClicks:-1}})).status,400)
  assert.equal((await (await callReceipt(restricted)).text()).split('\r\n').length,4)
  assert.equal((await readTermReceipts(db,'fixture','a',many.id,1,undefined,'pending',undefined,undefined,'',undefined,'花费降序',{zeroOrders:true})).total,0)
  console.log('PASS combined performance thresholds and scoped export')
  const fullDownload=await callReceipt(exportAll)
  assert.equal(fullDownload.status,200)
  assert.match(fullDownload.headers.get('content-type'),/text\/csv/)
  const exportedRows=(await fullDownload.text()).split('\r\n')
  assert.equal(exportedRows.length,53)
  assert.ok(exportedRows[0].endsWith('"筛选 ACoS %（仅首行）"'))
  assert.ok(exportedRows[1].endsWith('"52","1378","104","208","52","1325.00"'))
  assert.ok(exportedRows.slice(2).every(row=>row.endsWith('"","","","","",""')))
  assert.ok(exportedRows[0].includes('"点击率 %","转化率 %","CPC USD"'))
  assert.ok(exportedRows[1].includes('"40.00","25.00","13.00"'))
  assert.equal(last.context.from,scope.startDate)
  assert.equal(last.context.to,scope.endDate)
  assert.equal(last.context.report,many.id.slice(0,15))
  assert.ok(exportedRows[1].includes('"美国站","'+last.context.account+'","'+last.context.report+'","2026-10-01","2026-10-07","全部广告组","待登记"'))
  await db.adAccount.update({where:{id:'a'},data:{name:'=test,account'}})
  assert.equal((await callReceipt(exportAll)).status,409)
  const renamed=await filtered('pending')
  const safeCsv=await (await callReceipt({...exportAll,version:renamed.version})).text()
  assert.ok(safeCsv.includes("\u0022'=test,account\u0022"))
  await db.adAccount.update({where:{id:'a'},data:{name:last.context.account}})
  console.log('PASS report dates, account rename invalidation and safe CSV account label')
  assert.equal((await callReceipt({...exportAll,query:'cross-page-1'})).status,409)
  assert.equal((await callReceipt({...exportAll,page:1})).status,400)
  assert.equal(last.items.length,2)
  assert.deepEqual(last.summary,{conflictCount:0,conflictSpend:0,distinctTerms:52,zeroOrderCount:0,zeroOrderSpend:0,spend:1378,sales:104,orders:52,clicks:208,acos:1325})
  let withdrawn=false
  const revokeDuringWrite=db.$extends({query:{auditLog:{async create({args,query}){
    const result=await query(args)
    if(!withdrawn&&args.data.entityType==='AdTermReceipt'){
      withdrawn=true
      await db.rolePermission.deleteMany({where:{roleId:'editor',permissionId:'manage'}})
    }
    return result
  }}}})
  const beforeRevoke=await db.auditLog.count({where:{entityType:'AdTermReceipt'}})
  try{
    await assert.rejects(saveTermReceipts(revokeDuringWrite,'fixture','a',many.id,last.items.map(r=>({...receipt,row:r.row}))),
      e=>/权限/.test(e.message)||e.meta?.code==='40001')
    assert.equal(withdrawn,true)
    assert.equal(await db.auditLog.count({where:{entityType:'AdTermReceipt'}}),beforeRevoke)
  }finally{
    await db.rolePermission.createMany({data:[{roleId:'editor',permissionId:'manage'}],skipDuplicates:true})
  }
  console.log('PASS mid-batch role withdrawal rolls back both manual receipts')
  await record(last.items.map((r,i)=>({...receipt,...(i?{criteria,decision:'拟加精准词'}:{}),row:r.row,outcome:i?'执行失败':'保留观察'})),'a',many.id)
  assert.equal((await callReceipt(exportAll)).status,409)
  const pendingOnly=await filtered('pending',2)
  assert.equal(pendingOnly.page,1)
  assert.deepEqual(pendingOnly.counts,{crossGroup:0,all:52,pending:50,recorded:2,failed:1,resolved:0,different:1,unrated:1})
  assert.equal(pendingOnly.backlog.pending.spend,1375)
  assert.equal(pendingOnly.backlog.failed.spend,1)
  assert.equal(pendingOnly.items.length,50)
  assert.equal(pendingOnly.summary.spend,1375)
  assert.equal((await filtered('failed')).summary.spend,1)
  assert.equal((await filtered('recorded')).items.length,2)
  assert.equal((await filtered('failed')).items[0].row,last.items[1].row)
  assert.equal((await readTermReceipts(db,'fixture','a',repeated.id,1,2,'recorded')).total,0)
  process.env.ADS_TERM_RECEIPTS_DEV='1'
  const resolve={action:'RESOLVE',sourceVersion:last.sourceVersion,accountId:'a',reportId:many.id,confirm:true,
    entries:[{...receipt,decision:'拟加精准词',row:last.items[1].row,outcome:'人工已处理'}]}
  assert.equal((await callReceipt({...resolve,confirm:false})).status,400)
  assert.equal((await callReceipt({...resolve,sourceVersion:beforeRevision.sourceVersion})).status,412)
  assert.equal((await callReceipt({...resolve,sourceVersion:undefined})).status,400)
  assert.equal((await callReceipt({...resolve,entries:[...resolve.entries,{...resolve.entries[0],row:last.items[0].row}]})).status,409)
  assert.equal(await db.auditLog.count({where:{action:'MANUAL_RESOLVED'}}),0)
  const checkFollow={action:'VERIFY',operation:'RESOLVE',accountId:'a',reportId:many.id,entries:resolve.entries}
  assert.equal((await callReceipt(checkFollow)).status,409)
  assert.equal(await db.auditLog.count({where:{action:'MANUAL_RESOLVED'}}),0)
  const failureLog=await db.auditLog.findFirstOrThrow({where:{entityType:'AdTermReceipt',details:{path:['outcome'],equals:'执行失败'}}})
  await db.auditLog.update({where:{id:failureLog.id},data:{details:{...failureLog.details,evidence:{...failureLog.details.evidence,version:9}}}})
  assert.equal((await callReceipt(resolve)).status,409)
  assert.equal(await db.auditLog.count({where:{action:'MANUAL_RESOLVED'}}),0)
  await db.auditLog.update({where:{id:failureLog.id},data:{details:failureLog.details}})
  console.log('PASS unsupported original evidence blocks follow-up before append')
  {
    let changed=false
    const racing=db.$extends({query:{auditLog:{async create({args,query}){
      const result=await query(args)
      if(!changed&&args.data.action==='MANUAL_RESOLVED'){
        await db.auditLog.update({where:{id:failureLog.id},data:{details:{...failureLog.details,outcome:'保留观察'}}})
        changed=true
      }
      return result
    }}}})
    try{
      await assert.rejects(saveTermReceipts(racing,'fixture','a',many.id,resolve.entries,undefined,true),/未找到对应失败回执/)
      assert.equal(changed,true)
      assert.equal(await db.auditLog.count({where:{action:'MANUAL_RESOLVED'}}),0)
    }finally{
      await db.auditLog.update({where:{id:failureLog.id},data:{details:failureLog.details}})
    }
    console.log('PASS changed original failure rolls back in-flight follow-up')
  }
  const resolved=await Promise.all([callReceipt(resolve),callReceipt(resolve)])
  assert.deepEqual((await (await callReceipt(checkFollow)).json()).data,{verified:1})
  console.log('PASS read-only manual and follow-up receipt verification never creates records')
  assert.deepEqual(await Promise.all(resolved.map(async r=>(await r.json()).data.created)).then(a=>a.sort()),[0,1])
  assert.equal((await filtered('failed')).total,0)
  const complete=(await filtered('recorded')).items.find(r=>r.row===last.items[1].row)
  assert.equal(complete.receipt.outcome,'执行失败')
  assert.ok(complete.receipt.resolvedAt)
  const followed=await filtered('resolved')
  assert.deepEqual(followed.backlog.failed,{spend:0,zeroOrderSpend:0})
  assert.equal(followed.total,1)
  assert.equal(followed.summary.spend,1)
  assert.equal(followed.counts.recorded,2)
  const divergence=(await (await callReceipt({...readBody,reportId:many.id,filter:'different',page:2})).json()).data
  assert.equal(divergence.page,1)
  assert.equal(divergence.total,1)
  assert.equal(divergence.summary.spend,1)
  assert.ok(divergence.items[0].receipt.resolvedAt)
  assert.deepEqual(divergence.differenceReasons,[{label:'指标未达到判断门槛',count:1}])
  assert.equal((await filtered('unrated')).summary.spend,2)
  assert.equal((await filtered('unrated')).items[0].receipt.basis,null)
  const cross={...readBody,reportId:many.id,decision:'拟加精准词',outcome:'执行失败',filter:'resolved',page:2}
  const selectedReceipt=(await (await callReceipt(cross)).json()).data
  assert.deepEqual(selectedReceipt.counts,{crossGroup:0,all:1,pending:0,recorded:1,failed:0,resolved:1,different:1,unrated:0})
  assert.equal(selectedReceipt.summary.spend,1)
  const byTerm=(await (await callReceipt({...cross,query:'CROSS-PAGE-0'})).json()).data
  assert.equal(byTerm.total,1)
  assert.equal(byTerm.summary.spend,1)
  const none=(await (await callReceipt({...cross,query:'cross-page-51'})).json()).data
  assert.equal(none.counts.all,0)
  assert.equal(none.summary.spend,0)
  console.log('PASS source and term query before pagination and receipt totals')
  const {page:ignoredPage,...selection}=cross
  const csvResponse=await callReceipt({...selection,action:'EXPORT',version:selectedReceipt.version})
  assert.equal(csvResponse.status,200)
  const csv=await csvResponse.text()
  assert.equal(csv.split('\r\n').length,2)
  assert.ok(csv.includes('"已跟进","拟加精准词","执行失败"'))
  assert.match(csv,/指标未达到判断门槛.*拟加精准词.*执行失败.*人工已处理/)
  assert.doesNotMatch(csv,/campaignId|adGroupId|9007199254740993/)
  const followLog=await db.auditLog.findUniqueOrThrow({where:{id:'trf_'+failureLog.entityId}})
  const verifyBlocked=async()=>{
    assert.equal((await callReceipt(cross)).status,409)
    assert.equal((await callReceipt({...selection,action:'EXPORT',version:selectedReceipt.version})).status,409)
    assert.equal((await callReceipt(checkFollow)).status,409)
    assert.equal((await callReceipt(resolve)).status,409)
  }
  for(const patch of [{createdAt:new Date(failureLog.createdAt.getTime()-1)},
    {details:{...followLog.details,criteria}},{details:{...followLog.details,evidence:failureLog.details.evidence}}]){
    await db.auditLog.update({where:{id:followLog.id},data:patch})
    await verifyBlocked()
    await db.auditLog.update({where:{id:followLog.id},data:{createdAt:followLog.createdAt,details:followLog.details}})
  }
  await db.auditLog.update({where:{id:failureLog.id},data:{id:'held-for-orphan-test'}})
  await verifyBlocked()
  await assert.rejects(record([{row:failureLog.details.row,decision:failureLog.details.decision,outcome:'执行失败'}],'a',many.id),/跟进回执/)
  assert.equal(await db.auditLog.findUnique({where:{id:failureLog.id}}),null)
  await db.auditLog.update({where:{id:'held-for-orphan-test'},data:{id:failureLog.id}})
  assert.equal((await callReceipt(checkFollow)).status,200)
  console.log('PASS orphan, backdated and conflicting follow-ups block read, CSV, replay and original recreation')
  console.log('PASS scoped CSV across pages, stale refusal and original follow-up evidence')
  assert.equal(selectedReceipt.page,1)
  assert.equal(selectedReceipt.items[0].receipt.outcome,'执行失败')
  assert.equal((await callReceipt({...cross,decision:'unknown'})).status,400)
  const excluded=(await (await callReceipt({...cross,outcome:'人工已处理'})).json()).data
  assert.equal(excluded.counts.all,0)
  assert.equal(excluded.total,0)
  assert.equal(excluded.summary.spend,0)
  assert.deepEqual(excluded.differenceReasons,[])
  console.log('PASS original outcome and decision intersect across pages without double counting follow-up')
  console.log('PASS decision difference survives follow-up and missing evidence is separate from pending')
  assert.equal(await db.auditLog.count({where:{action:'MANUAL_RESOLVED'}}),1)
  delete process.env.ADS_TERM_RECEIPTS_DEV
  console.log('PASS append-only resolution, mixed batch rollback and concurrent retry')
  console.log('PASS receipt filters before pagination, empty scope and last-page recovery')
  console.log('PASS grouped terms across page boundary and separate ad group receipts')
  console.log('PASS trusted report receipts, atomic rollback, permission and replay')
  const changed=load('@/lib/ads/report-import')
  assert.equal((await (await terms(firstImport.saved.id,'a')).json()).source,'API')
  const termsVersion=(await db.adAccount.findUniqueOrThrow({where:{id:'a'}})).updatedAt.toISOString()
  assert.equal((await terms(firstImport.saved.id,'a&accountVersion='+termsVersion)).status,200)
  const staleTerms=await terms(firstImport.saved.id,'a&accountVersion='+new Date(0).toISOString())
  assert.equal(staleTerms.status,409)
  assert.deepEqual(await staleTerms.json(),{})
  assert.equal((await terms(firstImport.saved.id,'a&accountVersion='+termsVersion+'&accountVersion='+termsVersion)).status,400)
  console.log('PASS terms require pinned account version when supplied')
  const archiveCoverage=()=>terms(firstImport.saved.id,'a&coverage=1&startDate=1999-01-01&endDate=1999-01-02')
  const storedWindow=await db.adReport.findUniqueOrThrow({where:{id:firstImport.saved.id}})
  const expectedWindow={startDate:storedWindow.startDate.toISOString().slice(0,10),endDate:storedWindow.endDate.toISOString().slice(0,10)}
  let coverageReads=0
  injected['@/lib/ads/owner-freshness']={ownerFreshness:async(_,user,account,now,period)=>{
    coverageReads++
    assert.equal(account,'a')
    assert.deepEqual(period,expectedWindow)
    return {orderWindow:{...period,shipped:11,sampled:4}}
  }}
  assert.deepEqual((await (await archiveCoverage()).json()).orderWindow,{...expectedWindow,shipped:11,sampled:4})
  assert.equal((await (await terms('s','a&coverage=1')).json()).orderWindow,undefined)
  assert.equal(coverageReads,1)
  {
    const original=injected['@/lib/ads/owner-freshness']
    const evidence=await db.auditLog.findFirstOrThrow({where:{entityId:firstImport.saved.id,action:'IMPORT'}})
    let changedProof=false
    injected['@/lib/ads/owner-freshness']={ownerFreshness:async()=>{
      await db.auditLog.update({where:{id:evidence.id},data:{details:{...evidence.details,accountId:'withdrawn'}}})
      changedProof=true
      return {orderWindow:{...expectedWindow,shipped:11,sampled:4}}
    }}
    try{
      const blocked=await archiveCoverage()
      assert.equal(changedProof,true)
      assert.equal(blocked.status,422)
      assert.deepEqual(await blocked.json(),{})
    }finally{
      injected['@/lib/ads/owner-freshness']=original
      await db.auditLog.update({where:{id:evidence.id},data:{details:evidence.details}})
    }
    console.log('PASS invalidated import proof during coverage hides terms and order data')
  }
  const beforeImport=await db.adReport.count()
  await assert.rejects(changed.importSearchReport(db,'fixture','a',async(url,opts)=>{
    if(new URL(url).pathname==='/sample'){
      await db.adAccount.update({where:{id:'a'},data:{externalId:'43'}})
      return new Response(require('zlib').gzipSync(JSON.stringify([{...raw[0],searchTerm:'stale'}])))
    }
    return fixtureFetch(url,opts)
  }),/账户或授权已变更/)
  assert.equal(await db.adReport.count(),beforeImport)
  assert.equal(await reportBinding(),'mismatch')
  const oldTerms=await archiveCoverage()
  assert.equal(coverageReads,1)
  delete injected['@/lib/ads/owner-freshness']
  assert.equal(oldTerms.status,422)
  assert.deepEqual(await oldTerms.json(),{})
  console.log('PASS historical terms reject archived rows from a previous profile')
  await db.adAccount.update({where:{id:'a'},data:{externalId:'42'}})
  const {runScheduledReport}=load('@/lib/ads/report-schedule')
  const key='ads.sp.grant.test'
  const version=(await db.adAccount.findUniqueOrThrow({where:{id:'a'}})).updatedAt
  const grant={state:'approved',action:'IMPORT_US_SP_SEARCH_TERMS',executor:'fixture',approver:'second',accountId:'a',
    accountVersion:version.toISOString(),startsAt:new Date(Date.now()-10000).toISOString(),
    expiresAt:new Date(Date.now()+60000).toISOString(),enabled:true}
  const configure=async patch=>{
    const value=JSON.stringify({...grant,...patch})
    await db.systemConfig.upsert({where:{key},create:{key,value},update:{value}})
  }
  const scheduledPaths=[]
  const scheduled=()=>runScheduledReport(db,'test',async(...args)=>{scheduledPaths.push(new URL(args[0]).pathname);return fixtureFetch(...args)})
  await assert.rejects(scheduled(),/未配置/)
  await configure({})
  await assert.rejects(scheduled(),/归档权限/)
  await db.user.create({data:{id:'second',email:'second@example.invalid',isApproved:true}})
  await db.userRole.create({data:{roleId:'editor',userId:'second'}})
  for(const invalid of [{approver:'fixture'},{accountId:'other'},{expiresAt:new Date(0).toISOString()},{enabled:false}]){
    await configure(invalid)
    await assert.rejects(scheduled())
  }
  assert.deepEqual(scheduledPaths,[])
  await configure({})
  await assert.rejects(scheduled(),/归档权限/)
  const {requestReportGrant,decideReportGrant,reviewReportGrant}=load('@/lib/ads/report-grant')
  const proposal={accountId:'a',approver:'second',startsAt:grant.startsAt,expiresAt:grant.expiresAt}
  const propose=id=>requestReportGrant(db,'fixture',id,proposal)
  const decide=(id,digest,action,user='second')=>decideReportGrant(db,user,id,digest,action)
  assert.equal(await reviewReportGrant(db,'second','test'),null)
  await propose('first')
  const pendingDigest=(await reviewReportGrant(db,'second','first')).digest
  await db.user.create({data:{id:'unrelated',email:'unrelated@example.invalid',isApproved:true}})
  await db.userRole.create({data:{roleId:'editor',userId:'unrelated'}})
  assert.equal(await reviewReportGrant(db,'unrelated','first'),null)
  await assert.rejects(propose('first'))
  await assert.rejects(decide('first',pendingDigest,'APPROVE','fixture'))
  await assert.rejects(decide('first','outdated','APPROVE'))
  const race=await Promise.allSettled([decide('first',pendingDigest,'APPROVE'),decide('first',pendingDigest,'APPROVE')])
  assert.equal(race.filter(r=>r.status==='fulfilled').length,1)
  const approved=race.find(r=>r.status==='fulfilled').value
  await assert.rejects(runScheduledReport(db,'first',async(url,opts)=>{
    assert.equal(new URL(url).pathname,'/auth/o2/token')
    await decide('first',approved,'REVOKE','fixture')
    return fixtureFetch(url,opts)
  }),/账户或授权已变更/)
  assert.equal((await reviewReportGrant(db,'second','first')).state,'revoked')
  await assert.rejects(runScheduledReport(db,'first',fixtureFetch))
  await assert.rejects(decide('first',pendingDigest,'APPROVE'))
  const rejected=await decide('second',await propose('second'),'REJECT')
  await assert.rejects(decide('second',rejected,'APPROVE'))
  await assert.rejects(runScheduledReport(db,'second',fixtureFetch))
  await decide('third',await propose('third'),'APPROVE')
  const {recentWindows}=load('@/lib/ads/report-import')
  const currentGrant=await reviewReportGrant(db,'second','third')
  const grantRow=await db.systemConfig.findUniqueOrThrow({where:{key:'ads.sp.grant.third'}})
  const scheduleInfo=()=>recentWindows(db,currentGrant,grantRow.id+'/'+grantRow.updatedAt.toISOString())
  for(const participant of ['second','fixture']){
    const roles=await db.userRole.findMany({where:{userId:participant}})
    const calls=[]
    try{
      await assert.rejects(runScheduledReport(db,'third',async(url,opts)=>{
        calls.push(new URL(url).pathname)
        await db.userRole.deleteMany({where:{userId:participant}})
        return fixtureFetch(url,opts)
      }),/账户或授权已变更/)
      assert.deepEqual(calls,['/auth/o2/token'])
      assert.equal((await scheduleInfo()).poll,null)
      assert.equal(await db.systemConfig.count({where:{key:{startsWith:'ads.sp.lease.'}}}),0)
    }finally{
      await db.userRole.createMany({data:roles,skipDuplicates:true})
    }
  }
  console.log('PASS atomic participant withdrawal stops next platform request and frees lease')
  let checkedWriteLock=false
  const freeRows=async()=>[
    (await db.$queryRaw`SELECT id FROM system_configs WHERE id=${grantRow.id} FOR UPDATE SKIP LOCKED`).length,
    (await db.$queryRaw`SELECT id FROM ad_accounts WHERE id='a' FOR UPDATE SKIP LOCKED`).length
  ]
  const lockProbe=new Proxy(db,{get(target,key){
    if(key!=='$transaction')return target[key]
    return (fn,opts)=>target.$transaction(async tx=>{
      const result=await fn(tx)
      if((await tx.systemConfig.count({where:{key:{startsWith:'ads.sp.delay.'}}}))>0){
        assert.deepEqual(await freeRows(),[0,0])
        checkedWriteLock=true
      }
      return result
    },opts)
  }})
  let lockProbeRequests=0
  const delayed=await runScheduledReport(lockProbe,'third',async(url,opts)=>{
    assert.deepEqual(await freeRows(),[1,1])
    lockProbeRequests++
    return new URL(url).pathname==='/reporting/reports'?new Response(null,{status:429,headers:{'Retry-After':'180'}}):fixtureFetch(url,opts)
  })
  assert.ok(lockProbeRequests>0)
  assert.equal(delayed.state,'throttled')
  assert.equal(checkedWriteLock,true)
  assert.deepEqual(await freeRows(),[1,1])
  console.log('PASS grant and account locked until checkpoint commit then released')
  const throttledInfo=await scheduleInfo()
  assert.equal(throttledInfo.poll.state,'throttled')
  assert.ok(Date.parse(throttledInfo.poll.retryAt)>Date.now())
  assert.ok(delayed.retrySeconds>170&&delayed.retrySeconds<=180)
  const delayWhere={key:{startsWith:'ads.sp.delay.'}}
  const retryLater=()=>load('@/lib/ads/report-schedule').runScheduledReport(db,'third',async()=>{throw Error('early poll')})
  assert.equal((await retryLater()).state,'throttled')
  const delayRow=await db.systemConfig.findFirstOrThrow({where:delayWhere})
  for(const value of ['throttled/999999999999999999999','queued/1','queued/20/extra','other/60']){
    await db.systemConfig.update({where:{id:delayRow.id},data:{value}})
    assert.equal((await scheduleInfo()).poll.state,'invalid')
    await assert.rejects(retryLater(),/轮询/)
  }
  for(const value of ['queued/20','processing/120']){
    for(const updatedAt of [new Date(),new Date(0)]){
      await db.systemConfig.update({where:{id:delayRow.id},data:{value,updatedAt}})
      assert.deepEqual((await scheduleInfo()).poll,{state:'invalid'})
      await assert.rejects(retryLater(),/轮询缺少报表断点/)
    }
  }
  await db.systemConfig.update({where:{id:delayRow.id},data:{value:delayRow.value}})
  console.log('PASS scoped schedule rejects malformed delay without network')
  await db.systemConfig.updateMany({where:delayWhere,data:{updatedAt:new Date(0)}})
  console.log('PASS 429 survives process restart and skips external requests')
  let requestPeriod
  const queued=await runScheduledReport(db,'third',async(url,opts)=>{
    if(new URL(url).pathname!=='/reporting/reports')return fixtureFetch(url,opts)
    requestPeriod=JSON.parse(opts.body)
    return Response.json({status:'PROCESSING',reportId:scope.reportId,createdAt:new Date(Date.now()-3600000).toISOString()})
  })
  assert.equal(queued.retrySeconds,120)
  const queuedInfo=await scheduleInfo()
  assert.equal(queuedInfo.poll.state,queued.state)
  assert.equal(queuedInfo.poll.window,'current')
  assert.ok(!JSON.stringify(queuedInfo).includes(scope.reportId))
  const checkpointRow=(await db.systemConfig.findMany({where:{key:{startsWith:'ads.sp.pending.'}}})).find(r=>r.value.includes(scope.reportId))
  const alterPending=value=>db.systemConfig.update({where:{id:checkpointRow.id},data:{value}})
  await alterPending(JSON.stringify({...queuedInfo.windows[1],id:scope.reportId}))
  assert.equal((await scheduleInfo()).poll.window,'previous')
  const waitingPrevious=await retryLater()
  assert.equal(waitingPrevious.state,'processing')
  assert.equal(waitingPrevious.startDate,queuedInfo.windows[1].startDate)
  assert.equal(waitingPrevious.endDate,queuedInfo.windows[1].endDate)
  await alterPending(JSON.stringify({startDate:'2000-01-01',endDate:'2000-01-07',id:scope.reportId}))
  assert.deepEqual((await scheduleInfo()).poll,{state:'review',startDate:'2000-01-01',endDate:'2000-01-07',retryAt:queuedInfo.poll.retryAt})
  const recoveryDelay=await runScheduledReport(db,'third',async()=>{throw Error('early historical poll')},
    {startDate:'2000-01-01',endDate:'2000-01-07',confirmResume:true})
  assert.equal(recoveryDelay.state,'processing')
  assert.equal(recoveryDelay.startDate,'2000-01-01')
  assert.ok(recoveryDelay.retrySeconds>0)
  for(const startDate of ['invalid-private','2000-01-02','1999-12-32']){
    await alterPending(JSON.stringify({startDate,endDate:'2000-01-07',id:scope.reportId}))
    assert.deepEqual((await scheduleInfo()).poll,{state:'invalid'})
    await assert.rejects(retryLater(),/报表断点期间异常/)
  }
  await alterPending(JSON.stringify({startDate:'2099-01-01',endDate:'2099-01-07',id:scope.reportId}))
  assert.equal((await scheduleInfo()).poll.state,'invalid')
  await assert.rejects(retryLater(),/报表断点期间异常/)
  await alterPending(JSON.stringify({...queuedInfo.windows[0],id:'bad-report-id'}))
  assert.equal((await scheduleInfo()).poll.state,'invalid')
  await assert.rejects(retryLater(),/报表断点格式异常/)
  await alterPending('bad')
  assert.equal((await scheduleInfo()).poll.state,'invalid')
  await alterPending(checkpointRow.value)
  console.log('PASS scoped schedule polling and previous window')
  assert.equal((await retryLater()).state,'processing')
  await db.systemConfig.updateMany({where:delayWhere,data:{updatedAt:new Date(0)}})
  const oldPeriod={startDate:'2000-01-01',endDate:'2000-01-07'}
  await alterPending(JSON.stringify({...oldPeriod,id:scope.reportId}))
  await assert.rejects(retryLater(),/超出自动续查窗口/)
  const oldDigest=require('node:crypto').createHash('sha256').update(JSON.stringify([checkpointRow.key,oldPeriod.startDate,oldPeriod.endDate])).digest('hex')
  for(const prefix of ['empty_','spdone_']){
    const entry=await db.auditLog.create({data:{id:prefix+oldDigest,userId:'fixture',action:prefix==='empty_'?'EMPTY_REPORT':'REPORT_COMPLETE',entityType:'AdAccount',entityId:'a',details:oldPeriod}})
    assert.deepEqual((await scheduleInfo()).poll,{state:'conflict',...oldPeriod})
    await assert.rejects(runScheduledReport(db,'third',async()=>{throw Error('unexpected network')},{...oldPeriod,confirmResume:true}),/断点与完成凭证并存|空报告缺少完成回执/)
    await db.auditLog.delete({where:{id:entry.id}})
  }
  console.log('PASS historical task conflicts block resume and reveal only dates')
  const unavailable=async(url,opts)=>new URL(url).pathname==='/reporting/reports/'+scope.reportId?
    Response.json({status:'FAILED',reportId:scope.reportId}):fixtureFetch(url,opts)
  await assert.rejects(runScheduledReport(db,'third',unavailable,{...oldPeriod,confirmResume:true}),/平台生成报告失败/)
  assert.equal((await scheduleInfo()).poll,null)
  const unavailableWhere={entityId:checkpointRow.id,action:'REPORT_UNAVAILABLE'}
  assert.equal((await db.auditLog.deleteMany({where:unavailableWhere})).count,1)
  await db.systemConfig.create({data:{key:checkpointRow.key,value:checkpointRow.value}})
  console.log('PASS scoped schedule expired recovery clears failed task and delay')
  const continueReport=(url,opts)=>new URL(url).pathname==='/reporting/reports/'+scope.reportId?
    Response.json({...requestPeriod,status:'COMPLETED',reportId:scope.reportId,url:'https://fixture.s3.amazonaws.com/sample'}):fixtureFetch(url,opts)
  let unblockDownload, signalDownload
  const paused=new Promise(resolve=>unblockDownload=resolve)
  const downloading=new Promise(resolve=>signalDownload=resolve)
  const staleRun=runScheduledReport(db,'third',async(...args)=>{
    if(new URL(args[0]).pathname==='/sample'){signalDownload();await paused}
    return continueReport(...args)
  })
  await Promise.race([downloading,staleRun.then(()=>{throw Error('expected download')})])
  const oldLease=await db.systemConfig.findFirstOrThrow({where:{key:{startsWith:'ads.sp.lease.'}}})
  await db.systemConfig.update({where:{id:oldLease.id},data:{updatedAt:new Date(0)}})
  const checked=await runScheduledReport(db,'third',async(...args)=>{
    if(!scheduledPaths.length){
      unblockDownload()
      await assert.rejects(staleRun,/账户或授权已变更/)
      assert.notEqual((await db.systemConfig.findUniqueOrThrow({where:{id:oldLease.id}})).value,oldLease.value)
      console.log('PASS stale download cannot overwrite successor or release its lease')
      await assert.rejects(load('@/lib/ads/report-schedule').runScheduledReport(db,'third',fixtureFetch),/已被认领/)
    }
    scheduledPaths.push(new URL(args[0]).pathname)
    return continueReport(...args)
  })
  assert.equal(await db.systemConfig.count({where:{key:{startsWith:'ads.sp.lease.'}}}),0)
  console.log('PASS independent report worker cannot claim active grant')
  assert.equal(await db.systemConfig.count({where:delayWhere}),0)
  assert.equal(checked.saved.created,false)
  const replay=()=>load('@/lib/ads/report-schedule').runScheduledReport(db,'third',async()=>{throw Error('unexpected network')})
  {
    let inserted,requests=0
    const changed=db.$extends({query:{systemConfig:{async findUnique({args,query}){
      const result=await query(args)
      if(!inserted&&args.where.key===checkpointRow.key&&!result)
        inserted=await db.systemConfig.create({data:{key:checkpointRow.key,value:checkpointRow.value}})
      return result
    }}}})
    try{
      await assert.rejects(runScheduledReport(changed,'third',async()=>{requests++;throw Error('unexpected network')}),/报表断点已变化/)
      assert.equal(requests,0)
      assert.equal((await db.systemConfig.findUniqueOrThrow({where:{id:inserted.id}})).value,checkpointRow.value)
    }finally{
      if(inserted)await db.systemConfig.delete({where:{id:inserted.id}})
    }
    console.log('PASS newly inserted checkpoint blocks stale scheduler replay')
  }
  const stalePending=await db.systemConfig.create({data:{key:checkpointRow.key,value:checkpointRow.value}})
  await assert.rejects(replay(),/断点与完成凭证并存/)
  const collision=await scheduleInfo()
  assert.equal(collision.poll.state,'conflict')
  assert.equal(collision.windows[0].analysisKey,undefined)
  assert.equal(collision.windows[0].metrics,undefined)
  assert.equal((await db.systemConfig.findUniqueOrThrow({where:{id:stalePending.id}})).value,checkpointRow.value)
  const damagedDelay=await db.systemConfig.create({data:{key:delayRow.key,value:'bad-delay'}})
  const combined=await scheduleInfo()
  assert.deepEqual(combined.poll,collision.poll)
  assert.equal(combined.windows[0].verification,'invalid-receipt')
  assert.equal(combined.windows[0].analysisKey,undefined)
  assert.equal(combined.windows[0].metrics,undefined)
  assert.equal(combined.baseline,undefined)
  await assert.rejects(replay(),/轮询/)
  await db.systemConfig.delete({where:{id:damagedDelay.id}})
  console.log('PASS malformed delay cannot mask completion collision')
  const preceding=collision.windows[1]
  await db.systemConfig.update({where:{id:stalePending.id},data:{value:JSON.stringify({
    startDate:preceding.startDate,endDate:preceding.endDate,id:scope.reportId})}})
  const separate=await scheduleInfo()
  assert.equal(separate.poll.window,'previous')
  assert.equal(separate.windows[0].verification,'verified')
  assert.ok(separate.windows[0].analysisKey)
  await db.systemConfig.delete({where:{id:stalePending.id}})
  console.log('PASS retained checkpoint with completion blocks platform request and analysis')
  const reused=await replay()
  assert.equal(reused.reused,true)
  assert.equal(reused.saved.id,checked.saved.id)
  const tick=load('@/app/api/external/ads-report-tick/route').POST
  const secret=require('crypto').randomBytes(32).toString('hex')
  const trigger=(headers={},query='',body)=>tick(new NextRequest('http://localhost:3001/api/external/ads-report-tick'+query,{
    method:'POST',headers:{host:'localhost:3001','x-ads-report-token':secret,...headers},body}))
  const grantVersion=(await reviewReportGrant(db,'second','third')).digest
  Object.assign(process.env,{ADS_REPORT_TICK_TOKEN:secret,ADS_REPORT_GRANT_ID:'third',ADS_REPORT_GRANT_DIGEST:grantVersion})
  delete process.env.ADS_REPORT_TICK_DEV
  assert.equal((await trigger()).status,404)
  process.env.ADS_REPORT_TICK_DEV='1'
  assert.equal((await trigger({'x-ads-report-token':grantVersion})).status,401)
  assert.equal((await trigger({origin:'http://localhost:3001'})).status,403)
  assert.equal((await trigger({'x-ads-expected-scope':'0'.repeat(64)})).status,403)
  assert.equal((await trigger({'x-ads-expected-scope':''})).status,403)
  assert.equal((await trigger({},'?id=first')).status,400)
  assert.equal((await trigger({},'','{}')).status,400)
  process.env.ADS_REPORT_GRANT_DIGEST=require('crypto').randomBytes(32).toString('hex')
  const wrongGrant=await trigger()
  assert.equal(wrongGrant.status,503)
  assert.deepEqual(await wrongGrant.json(),{status:'review_required',reason:'grant'})
  process.env.ADS_REPORT_GRANT_DIGEST=grantVersion
  const conflictRow=await db.systemConfig.create({data:{key:checkpointRow.key,value:checkpointRow.value}})
  assert.deepEqual(await (await trigger()).json(),{status:'review_required',reason:'checkpoint'})
  await db.systemConfig.delete({where:{id:conflictRow.id}})
  const orphanDelay=await db.systemConfig.create({data:{key:delayRow.key,value:'processing/120'}})
  assert.deepEqual(await (await trigger()).json(),{status:'review_required',reason:'checkpoint'})
  assert.equal((await scheduleInfo()).poll.state,'invalid')
  await db.systemConfig.delete({where:{id:orphanDelay.id}})
  const scheduledKey={id:checked.saved.id}
  const beforeDamage=await db.adReport.findUniqueOrThrow({where:scheduledKey})
  const beforeEvidence=await db.auditLog.count()
  for(const profileTag of ['broken','0'.repeat(64)]){
    const damaged={...beforeDamage.consistencyCheck,profileTag}
    await db.adReport.update({where:scheduledKey,data:{consistencyCheck:damaged}})
    await assert.rejects(replay(),/已完成归档需复核/)
    const blockedTick=await trigger()
    assert.equal(blockedTick.status,503)
    assert.deepEqual(await blockedTick.json(),{status:'review_required',reason:'reconcile'})
    assert.deepEqual((await db.adReport.findUniqueOrThrow({where:scheduledKey})).consistencyCheck,damaged)
    assert.equal(await db.auditLog.count(),beforeEvidence)
  }
  await db.adReport.update({where:scheduledKey,data:{consistencyCheck:beforeDamage.consistencyCheck}})
  assert.equal((await replay()).reused,true)
  assert.equal(await db.auditLog.count(),beforeEvidence)
  console.log('PASS scheduled marker damage blocks reuse until restoration without duplicate evidence')
  const successfulTick=await trigger()
  const healthScope=load('@/lib/ads/report-trigger').reportHealthScope('third',grantVersion)
  assert.equal(successfulTick.headers.get('x-ads-health-scope'),healthScope)
  assert.notEqual(wrongGrant.headers.get('x-ads-health-scope'),healthScope)
  const {reportHealth,dailyHealth}=load('@/lib/ads/report-health')
  {
    const now=Date.parse('2026-12-24T08:05:00Z')
    const env={ADS_REPORT_WINDOW:'today',ADS_REPORT_GRANT_ID:'third',ADS_REPORT_GRANT_DIGEST:grantVersion}
    const scope=require('../scripts/ads-report-health.cjs').expectedScope(env,new Date(now))
    const read=async()=>JSON.stringify({scope,at:now,since:now,state:'ready',private:'hidden'})
    const [today,yesterday]=await dailyHealth('third',grantVersion,now,read)
    assert.deepEqual(today,{window:'today',day:'2026-12-24',run:{state:'ready',at:new Date(now).toISOString()}})
    assert.deepEqual(yesterday,{window:'yesterday',day:'2026-12-23',run:null})
    assert.equal((await dailyHealth('third',grantVersion,now+86400000,read))[0].run,null)
    assert.equal((await dailyHealth('third','changed',now,read))[0].run,null)
    assert.equal(await reportHealth('third',grantVersion,now,read),null)
    console.log('PASS daily health rejects adjacent dates, weekly scope and replaced grants')
  }
  const sample=async()=>JSON.stringify({scope:healthScope,since:1000,at:1000,state:'failed',reason:'checkpoint',private:'hidden'})
  const projected=await reportHealth('third',grantVersion,1000,sample)
  assert.deepEqual(projected,{at:new Date(1000).toISOString(),state:'checkpoint'})
  assert.equal(await reportHealth('third','changed',1000,sample),null)
  assert.equal(await reportHealth('third',grantVersion,999,sample),null)
  assert.equal((await reportHealth('third',grantVersion,901001,sample)).state,'stale')
  const waitingHealth=(state,since,busySince,retryUntil)=>reportHealth('third',grantVersion,8000000,
    async()=>JSON.stringify({scope:healthScope,at:8000000,state,since,busySince,retryUntil}))
  assert.equal((await waitingHealth('busy',1,7400000)).state,'locked')
  assert.equal((await waitingHealth('busy',1,7400001)).state,'stalled')
  assert.equal((await waitingHealth('queued',800001)).state,'queued')
  assert.equal((await waitingHealth('throttled',800000)).state,'stalled')
  assert.equal((await waitingHealth('throttled',1,undefined,8000001)).state,'throttled')
  assert.equal((await waitingHealth('throttled',1,undefined,8000000)).state,'stalled')
  assert.equal((await waitingHealth('processing',1,undefined,8000001)).state,'stalled')
  assert.equal(await waitingHealth('busy',1,8000001),null)
  injected['@/lib/ads/report-health']={reportHealth:async()=>projected}
  assert.deepEqual(await successfulTick.json(),{status:'ready',empty:false,reused:true})
  const runner=require('../scripts/ads-report-tick.cjs').tick
  const callLocal=(url,opts)=>{
    assert.equal(url,'http://127.0.0.1:3001/api/external/ads-report-tick')
    assert.equal(opts.redirect,'error')
    return tick(new NextRequest(url,{...opts,headers:{...opts.headers,host:new URL(url).host}}))
  }
  assert.equal(await runner(callLocal),'verified')
  process.env.SYNC_US_ORDERS_TOKEN=secret
  await assert.rejects(runner(callLocal),/configuration/)
  assert.equal((await trigger()).status,404)
  delete process.env.SYNC_US_ORDERS_TOKEN
  delete process.env.ADS_REPORT_TICK_DEV
  assert.equal(await runner(callLocal),'disabled')
  console.log('PASS scoped ad report tick rejects overrides, stale approval, browser and wrong token')
  const {archiveStatus}=load('@/lib/ads/report-archive')
  const descriptor={accountId:'a',profileId:'42',startDate:checked.startDate,endDate:checked.endDate}
  assert.equal(await archiveStatus(db,descriptor,checked.saved.id),'verified')
  assert.equal(await archiveStatus(db,descriptor,'other-version'),'different')
  assert.equal(await archiveStatus(db,{...descriptor,startDate:'2001-01-01'},'other-version'),'missing')
  const target={id:checked.saved.id}
  const archived=await db.adReport.findUniqueOrThrow({where:target})
  await db.adReport.update({where:target,data:{rowCount:0}})
  assert.equal((await terms(target.id,'a')).status,422)
  await assert.rejects(replay(),/归档需复核/)
  await db.adReport.update({where:target,data:{rowCount:archived.rowCount}})
  console.log('PASS scheduled window reuses verified archive without network and rejects corrupt rows')
  assert.deepEqual(scheduledPaths,['/auth/o2/token','/v2/profiles','/reporting/reports/'+scope.reportId,'/sample'])
  assert.equal(await db.auditLog.count({where:{entityType:'AdsReportGrant'}}),7)
  console.log('PASS grant request, concurrent approval, decline, revocation, stale versions and audit')
  console.log('PASS scheduled report grant scope, expiry, independent approval, mid-flight revocation and replay')
  const api=load('@/app/api/v1/ads/report-grants/route')
  const session=injected['@/lib/auth-unified']
  const original=session.getUserFromRequest
  const id=require('crypto').randomUUID(), origin='http://localhost:3001'
  const endpoint=origin+'/api/v1/ads/report-grants'
  const get=()=>api.GET(new NextRequest(endpoint+'?id='+id,{headers:{host:'localhost:3001'}}))
  const post=(body,source=origin)=>api.POST(new NextRequest(endpoint,{method:'POST',
    headers:{host:'localhost:3001',origin:source,'content-type':'application/json'},body:JSON.stringify(body)}))
  const requestGrant={id,...proposal,action:'REQUEST'}
  delete process.env.ADS_REPORT_GRANTS_DEV
  assert.equal((await post(requestGrant)).status,404)
  const disabledRead=query=>api.GET(new NextRequest(endpoint+'?'+query,{headers:{host:'localhost:3001'}}))
  assert.deepEqual(await (await disabledRead('statusFor=a')).json(),{status:'managementOff'})
  for(const query of ['inboxFor=a','statusFor=a&openWindow=1','statusFor=a&statusFor=a','id='+id])
    assert.equal((await disabledRead(query)).status,404)
  process.env.ADS_REPORT_GRANTS_DEV='1'
  assert.equal((await post(requestGrant,'https://another.invalid')).status,403)
  assert.equal((await post({...requestGrant,executor:'second'})).status,400)
  const attempts=await Promise.all([post(requestGrant),post(requestGrant)])
  assert.deepEqual(attempts.map(r=>r.status).sort(),[201,409])
  const confirmed=(await (await get()).json()).data
  assert.equal(confirmed.approver,proposal.approver)
  assert.equal(confirmed.accountId,proposal.accountId)
  assert.equal(confirmed.startsAt,proposal.startsAt)
  assert.equal(confirmed.expiresAt,proposal.expiresAt)
  assert.equal((await post({...requestGrant,approver:'unrelated'})).status,409)
  assert.equal((await (await get()).json()).data.digest,confirmed.digest)
  console.log('PASS concurrent grant retry preserves original request fields and digest')
  const inboxFor=async()=>await (await api.GET(new NextRequest(endpoint+'?inboxFor=a',{headers:{host:'localhost:3001'}}))).json()
  const own=await inboxFor()
  assert.match(own.scope,/^[a-f0-9]{64}$/)
  const archivedIds=Array.from({length:20},()=>require('crypto').randomUUID())
  await db.auditLog.createMany({data:archivedIds.map(entityId=>({entityId,entityType:'AdsReportGrant',
    action:'REQUEST',userId:'fixture',createdAt:new Date(Date.now()+5000),details:{grant:proposal}}))})
  assert.equal((await inboxFor()).grants[0].id,id)
  await db.auditLog.deleteMany({where:{entityId:{in:archivedIds},entityType:'AdsReportGrant'}})
  console.log('PASS active pending grant remains visible beyond 20 newer requests')
  assert.ok(own.people.some(p=>p.id==='second'))
  assert.ok(!own.people.some(p=>p.id==='fixture'))
  assert.equal(own.grants[0].id,id)
  assert.equal(own.grants[0].canReview,false)
  assert.ok(!JSON.stringify(own).includes('@'))
  const statusFor=async()=>await (await api.GET(new NextRequest(endpoint+'?statusFor=a',{headers:{host:'localhost:3001'}}))).json()
  assert.deepEqual(await statusFor(),{status:'disabled'})
  process.env.ADS_REPORT_TICK_DEV='1'
  const importModule=load('@/lib/ads/report-import')
  for(const participant of ['second','fixture']){
    const originalActor=session.getUserFromRequest
    session.getUserFromRequest=async()=>({id:participant==='second'?'fixture':'second'})
    const roles=await db.userRole.findMany({where:{userId:participant}})
    assert.ok(roles.length)
    let read=false
    injected['@/lib/ads/report-import']={...importModule,recentWindows:async(...args)=>{
      const result=await importModule.recentWindows(...args)
      await db.userRole.deleteMany({where:{userId:participant}})
      read=true
      return result
    }}
    try{
      const controlled=load('@/app/api/v1/ads/report-grants/route')
      const response=await controlled.GET(new NextRequest(endpoint+'?statusFor=a',{headers:{host:'localhost:3001'}}))
      assert.equal(read,true)
      assert.deepEqual(await response.json(),{status:'invalid'})
      assert.deepEqual(await statusFor(),{status:'invalid'})
      await assert.rejects(replay(),/归档权限/)
      assert.equal(await db.systemConfig.count({where:{key:{startsWith:'ads.sp.lease.'}}}),0)
    }finally{
      if(read)await db.userRole.createMany({data:roles})
      delete injected['@/lib/ads/report-import']
      session.getUserFromRequest=originalActor
    }
  }
  console.log('PASS atomic participant withdrawal suppresses in-flight dashboard evidence and stops replay')
  const currentStatus=await statusFor()
  assert.equal(currentStatus.status,'configured')
  assert.deepEqual(currentStatus.hostRun,projected)
  assert.equal(currentStatus.poll,null)
  assert.equal(currentStatus.windows.length,2)
  assert.equal(currentStatus.windows[0].startDate,checked.startDate)
  assert.equal(currentStatus.windows[0].endDate,checked.endDate)
  assert.ok(Date.parse(currentStatus.windows[0].completedAt))
  assert.equal(currentStatus.windows[0].empty,false)
  assert.equal(currentStatus.windows[1].completedAt,null)
  assert.ok(!JSON.stringify(currentStatus).includes(checked.saved.id))
  assert.equal(currentStatus.windows[0].verification,'verified')
  const openWindow=key=>api.GET(new NextRequest(endpoint+'?statusFor=a&openWindow='+key,{headers:{host:'localhost:3001'}}))
  const keyForWindow=currentStatus.windows[0].analysisKey
  assert.deepEqual(await (await openWindow(keyForWindow)).json(),{reportId:checked.saved.id})
  const pinnedAccountVersion=(await db.adAccount.findUniqueOrThrow({where:{id:'a'}})).updatedAt.toISOString()
  const scheduledTerms=await terms(checked.saved.id,'a&coverage=1&accountVersion='+pinnedAccountVersion)
  assert.equal(scheduledTerms.status,200)
  const scheduledIdentity=(await scheduledTerms.json()).archive
  assert.equal(scheduledIdentity.id,checked.saved.id)
  assert.equal(scheduledIdentity.accountVersion,pinnedAccountVersion)
  assert.equal((await terms(checked.saved.id,'a&coverage=1&accountVersion='+keyForWindow)).status,400)
  console.log('PASS scheduled window resolves report with account timestamp, not window key')
  assert.equal((await openWindow('0'.repeat(64))).status,409)
  assert.equal((await openWindow('bad')).status,400)
  for(const extra of ['openWindow='+keyForWindow,'statusFor=other','inboxFor=a','id=third']){
    assert.equal((await openWindow(keyForWindow+'&'+extra)).status,400)
  }
  console.log('PASS report grant GET rejects mixed account and window scopes')
  assert.equal(currentStatus.windows[0].metrics.spend,archived.summary.spend)
  assert.equal(currentStatus.windows[0].metrics.sales,archived.summary.sales)
  assert.equal(currentStatus.windows[0].metrics.clicks,archived.summary.clicks)
  assert.equal(currentStatus.windows[1].metrics,undefined)
  assert.equal(currentStatus.windows[1].verification,'missing-receipt')
  await db.adReport.update({where:target,data:{rowCount:0}})
  assert.equal((await openWindow(keyForWindow)).status,409)
  assert.equal((await statusFor()).windows[0].verification,'unverified')
  assert.equal((await statusFor()).windows[0].metrics,undefined)
  await db.adReport.update({where:target,data:{rowCount:archived.rowCount}})
  const completion=(await db.auditLog.findMany({where:{action:'REPORT_COMPLETE'}})).find(r=>r.details.id===target.id)
  assert.equal(currentStatus.baseline,undefined)
  const weekDate=day=>new Date(Date.parse(day)-7*86400000).toISOString().slice(0,10)
  const earlier={startDate:weekDate(checked.startDate),endDate:weekDate(checked.endDate)}
  assert.deepEqual(currentStatus.baselineIssue,{...earlier,verification:'missing-receipt'})
  const earlierReport=await archive(raw,earlier)
  const earlierImport=await fixtureImport(earlierReport.id)
  const priorId='spdone_'+require('crypto').createHash('sha256').update(JSON.stringify([checkpointRow.key,earlier.startDate,earlier.endDate])).digest('hex')
  const weekReceipt=await db.auditLog.create({data:{id:priorId,userId:completion.userId,entityType:'AdAccount',entityId:'a',action:'REPORT_COMPLETE',details:{...earlier,id:earlierReport.id}}})
  const weekStatus=await statusFor()
  const weekKey=weekStatus.baseline.analysisKey
  assert.match(weekKey,/^[a-f0-9]{64}$/)
  assert.notEqual(weekKey,keyForWindow)
  const weekExport=key=>api.GET(new NextRequest(endpoint+'?statusFor=a&exportWeek='+key,{headers:{host:'localhost:3001'}}))
  assert.equal((await weekExport(keyForWindow)).status,409)
  assert.equal((await weekExport(weekKey+'&openWindow='+weekKey)).status,400)
  assert.equal((await weekExport(weekKey+'&breakdown=unknown')).status,400)
  const ranked=await weekExport(weekKey+'&breakdown=movers')
  assert.equal(ranked.status,200)
  assert.deepEqual(await ranked.json(),{movers:[]})
  assert.equal((await weekExport(weekKey+'&breakdown=movers&breakdown=term')).status,400)
  const termFile=await weekExport(weekKey+'&breakdown=term')
  assert.match(termFile.headers.get('content-type'),/^text\/csv/)
  const breakdown=await termFile.text()
  assert.match(breakdown,/搜索词.*出现范围/)
  assert.match(breakdown,/仅前期/)
  assert.match(breakdown,/仅本期/)
  assert.ok(!breakdown.includes(earlierReport.id)&&!breakdown.includes(weekKey))
  const weeklyCsv=await weekExport(weekKey)
  assert.match(weeklyCsv.headers.get('content-type'),/^text\/csv/)
  const weeklyRows=(await weeklyCsv.text()).split('\r\n')
  assert.equal(weeklyRows.length,4)
  assert.ok(weeklyRows[1].includes('"前 7 天","'+earlier.startDate+'","'+earlier.endDate+'",2,8,2,2,4,"50.00"'))
  assert.ok(weeklyRows[2].includes('"本期","'+checked.startDate+'","'+checked.endDate+'"'))
  assert.ok(weeklyRows[3].includes('"本期减前期"'))
  assert.ok(!weeklyRows.join('').includes(weekKey)&&!weeklyRows.join('').includes(earlierReport.id))
  const alternate=await archive([{...raw[0],searchTerm:'alternate current for weekly comparison'}],{startDate:checked.startDate,endDate:checked.endDate})
  const alternateImport=await fixtureImport(alternate.id)
  await db.auditLog.update({where:{id:completion.id},data:{details:{...completion.details,id:alternate.id}}})
  const replacedWeek=(await statusFor()).baseline
  assert.notEqual(replacedWeek.analysisKey,weekKey)
  assert.equal((await weekExport(weekKey)).status,409)
  assert.equal((await weekExport(weekKey+'&breakdown=term')).status,409)
  assert.equal((await weekExport(weekKey+'&breakdown=movers')).status,409)
  assert.equal((await openWindow(weekKey)).status,409)
  assert.deepEqual(await (await openWindow(replacedWeek.analysisKey)).json(),{reportId:earlierReport.id})
  await db.auditLog.update({where:{id:completion.id},data:{details:completion.details}})
  await db.auditLog.delete({where:{id:alternateImport.id}})
  await db.adReport.delete({where:{id:alternate.id}})
  assert.equal((await openWindow(replacedWeek.analysisKey)).status,409)
  assert.deepEqual(await (await openWindow(weekKey)).json(),{reportId:earlierReport.id})
  await db.adReport.update({where:target,data:{rowCount:0}})
  assert.equal((await openWindow(weekKey)).status,409)
  await db.adReport.update({where:target,data:{rowCount:archived.rowCount}})
  assert.deepEqual(weekStatus.baseline,{...earlier,analysisKey:weekKey,metrics:{terms:2,clicks:8,orders:2,spend:2,sales:4,acos:50}})
  assert.equal(weekStatus.baselineIssue,undefined)
  assert.equal(weekStatus.windows.length,2)
  assert.ok(!JSON.stringify(weekStatus).includes(earlierReport.id))
  await db.auditLog.update({where:{id:weekReceipt.id},data:{userId:'second'}})
  assert.equal((await statusFor()).baseline,undefined)
  assert.equal((await openWindow(weekKey)).status,409)
  assert.deepEqual((await statusFor()).baselineIssue,{...earlier,verification:'invalid-receipt'})
  await db.auditLog.update({where:{id:weekReceipt.id},data:{userId:completion.userId}})
  await db.auditLog.delete({where:{id:earlierImport.id}})
  assert.equal((await statusFor()).baseline,undefined)
  assert.equal((await openWindow(weekKey)).status,409)
  assert.deepEqual((await statusFor()).baselineIssue,{...earlier,verification:'unverified'})
  await db.auditLog.update({where:{id:weekReceipt.id},data:{details:{...earlier,id:null}}})
  assert.deepEqual((await statusFor()).baselineIssue,{...earlier,verification:'invalid-empty'})
  const weekEmpty=await db.auditLog.create({data:{id:'empty_'+priorId.slice(7),userId:completion.userId,entityType:'AdAccount',entityId:'a',action:'EMPTY_REPORT',details:{...earlier,source:'API',rowCount:0}}})
  const emptyWeek=await statusFor()
  assert.deepEqual(emptyWeek.baselineIssue,{...earlier,verification:'empty'})
  assert.equal(emptyWeek.baseline,undefined)
  await db.auditLog.delete({where:{id:weekEmpty.id}})
  await db.auditLog.delete({where:{id:weekReceipt.id}})
  await db.adReport.delete({where:{id:earlierReport.id}})
  console.log('PASS nonoverlapping week uses same grant, hides identifiers and rejects wrong executor')
  const doneWhere={id:completion.id}
  // 两个时点均无有效凭证与完整报告的组合，不能拼接成已验证结果。
  for(const replaying of [false,true]){
    let swapped=false
    const racing=db.$extends({query:{auditLog:{async findMany({args,query}){
      const result=await query(args)
      if(!swapped&&result.some(r=>r.id===completion.id)){
        await db.$transaction([
          db.auditLog.update({where:doneWhere,data:{action:'FIXTURE_DETACHED'}}),
          db.adReport.update({where:target,data:{rowCount:archived.rowCount}})
        ])
        swapped=true
      }
      return result
    }}}})
    await db.adReport.update({where:target,data:{rowCount:0}})
    try{
      if(replaying){
        let requests=0
        await assert.rejects(runScheduledReport(racing,'third',async()=>{requests++;throw Error('unexpected network')}),/已完成归档需复核/)
        assert.equal(requests,0)
      }else{
        const result=await recentWindows(racing,currentGrant,grantRow.id+'/'+grantRow.updatedAt.toISOString())
        assert.equal(result.windows[0].verification,'unverified')
        assert.equal(result.windows[0].analysisKey,undefined)
      }
      assert.equal(swapped,true)
      assert.equal((await scheduleInfo()).windows[0].verification,'invalid-receipt')
    }finally{
      await db.auditLog.update({where:doneWhere,data:{action:completion.action}})
      await db.adReport.update({where:target,data:{rowCount:archived.rowCount}})
    }
    console.log('PASS single snapshot during concurrent replacement',replaying?'scheduler':'dashboard')
  }
  const blank={...completion.details,id:null}
  await db.auditLog.update({where:doneWhere,data:{details:blank}})
  assert.equal((await statusFor()).windows[0].verification,'invalid-empty')
  await assert.rejects(replay(),/空报告凭证缺失/)
  const proofId='empty_'+completion.id.slice('spdone_'.length)
  const proof={startDate:checked.startDate,endDate:checked.endDate,source:'API',rowCount:0}
  await db.auditLog.create({data:{id:proofId,userId:completion.userId,action:'EMPTY_REPORT',entityType:'AdAccount',entityId:'a',details:proof}})
  assert.equal((await statusFor()).windows[0].verification,'empty')
  assert.equal((await replay()).empty,true)
  await db.auditLog.update({where:doneWhere,data:{details:completion.details}})
  const conflict=(await statusFor()).windows[0]
  assert.equal(conflict.verification,'invalid-receipt')
  assert.equal(conflict.analysisKey,undefined)
  assert.equal((await openWindow(keyForWindow)).status,409)
  await assert.rejects(replay(),/已完成归档需复核/)
  await db.auditLog.update({where:doneWhere,data:{details:blank,userId:'second'}})
  assert.equal((await statusFor()).windows[0].verification,'invalid-receipt')
  await assert.rejects(replay(),/完成记录不符/)
  await db.auditLog.update({where:doneWhere,data:{userId:completion.userId}})
  await db.auditLog.update({where:doneWhere,data:{id:'detached-fixture'}})
  assert.equal((await statusFor()).windows[0].verification,'invalid-empty')
  await assert.rejects(replay(),/空报告缺少完成回执/)
  await db.auditLog.update({where:{id:'detached-fixture'},data:{id:completion.id}})
  console.log('PASS incompatible empty and archived evidence or wrong executor blocks replay and analysis')
  await db.auditLog.update({where:{id:proofId},data:{details:{...proof,rowCount:1}}})
  assert.equal((await statusFor()).windows[0].verification,'invalid-empty')
  await assert.rejects(replay(),/空报告凭证缺失/)
  await db.auditLog.delete({where:{id:proofId}})
  await db.auditLog.update({where:doneWhere,data:{details:{...completion.details,startDate:'2000-01-01'}}})
  assert.equal((await statusFor()).windows[0].verification,'invalid-receipt')
  await assert.rejects(replay(),/完成记录不符/)
  await db.auditLog.update({where:doneWhere,data:{details:completion.details}})
  console.log('PASS scoped schedule completion windows and damaged evidence')
  const read=await get()
  assert.equal(read.headers.get('cache-control'),'private, no-store')
  const {digest}= (await read.json()).data
  const decision={action:'APPROVE',id,digest}
  assert.equal((await post(decision)).status,403)
  session.getUserFromRequest=async()=>({id:'unrelated'})
  assert.equal((await get()).status,404)
  assert.notEqual((await inboxFor()).scope,own.scope)
  assert.deepEqual((await inboxFor()).grants,[])
  assert.deepEqual(await statusFor(),{status:'missing'})
  session.getUserFromRequest=async()=>({id:'second'})
  assert.equal((await inboxFor()).grants[0].canReview,true)
  assert.equal((await post(decision)).status,200)
  assert.equal((await post(decision)).status,409)
  session.getUserFromRequest=original
  assert.equal((await post({action:'REVOKE',id,digest:(await (await get()).json()).data.digest})).status,200)
  assert.equal((await inboxFor()).grants[0].state,'revoked')
  console.log('PASS private grant inbox and eligible independent approvers')
  process.env.ADS_REPORT_GRANT_ID=id
  assert.deepEqual(await statusFor(),{status:'invalid'})
  delete process.env.ADS_REPORT_TICK_DEV
  delete process.env.ADS_REPORT_GRANTS_DEV
  console.log('PASS schedule status hides unrelated grants, secrets and revoked authorization')
  console.log('PASS grant API flag, origin, impersonation, duplicate, session review and revocation')
  delete injected['@/lib/crypto-utils']
  console.log('PASS account rebound during download rejects stale data')
  console.log('PASS offline API download to audited archive, replay, manual isolation and revocation')
  }
  assert.equal((await deactivate()).status,200)
  assert.equal((await deactivate()).status,404)
  assert.equal((await checkScope('a')).status,403)
  assert.equal(await db.auditLog.count(),40)
  {
    injected['@/lib/sync']={platformRegistry:{get:()=>({platformName:'fixture'})}}
    const config=load('@/app/api/sync/config/route')
    const {migrateAmazonConfig}=load('@/lib/sync/config-security')
    const api='http://localhost/api/sync/config'
    const put=credentials=>config.PUT(new NextRequest(api,{method:'PUT',body:JSON.stringify({platformCode:'amazon',marketplaceId:'test',credentials})}))
    const original={lwaClientSecret:require('crypto').randomUUID(),lwaRefreshToken:require('crypto').randomUUID()}
    const row=await db.platformSyncConfig.create({data:{platformCode:'amazon',marketplaceId:'test',platformName:'fixture',credentials:original}})
    const where={id:row.id}
    assert.equal((await config.GET(new NextRequest(api))).status,403)
    assert.equal((await put({})).status,403)
    await db.permission.create({data:{id:'settings',code:'settings:edit',module:'settings',name:'settings',displayName:'fixture'}})
    await db.rolePermission.create({data:{roleId:'editor',permissionId:'settings'}})
    delete process.env.ENCRYPTION_KEY
    await assert.rejects(migrateAmazonConfig('fixture',row.id,row.updatedAt),/加密配置/)
    assert.equal((await put({lwaClientSecret:'new'})).status,500)
    process.env.ENCRYPTION_KEY=require('crypto').randomBytes(32).toString('hex')
    await migrateAmazonConfig('fixture',row.id,row.updatedAt)
    await assert.rejects(migrateAmazonConfig('fixture',row.id,row.updatedAt))
    const stored=async()=> (await db.platformSyncConfig.findUniqueOrThrow({where})).credentials
    const sealed=await stored()
    assert.equal(typeof sealed,'string')
    const {decryptCredentials}=load('@/lib/crypto-utils')
    assert.deepEqual(decryptCredentials(sealed),original)
    for(const response of [await config.GET(new NextRequest(api)),await config.GET(new NextRequest(api+'?platformCode=amazon&marketplaceId=test')),await put({lwaClientSecret:''})]){
      assert.equal(response.status,200)
      assert.doesNotMatch(await response.text(),/credentials|lwaClientSecret|lwaRefreshToken/)
    }
    assert.equal(await stored(),sealed)
    assert.equal((await put({lwaClientSecret:'replacement'})).status,200)
    assert.deepEqual(decryptCredentials(await stored()),{...original,lwaClientSecret:'replacement'})
    const {sealedCredentials}=load('@/lib/sync/config-security')
    const site=await db.platformSyncConfig.create({data:{platformCode:'amazon',marketplaceId:'us',platformName:'fixture',
      credentials:sealedCredentials({},{sellerId:'seller-a',marketplaceId:'us'})}})
    await db.platformAccount.update({where:{id:'a'},data:{shopId:'seller-a',userId:'fixture',isActive:true}})
    const order=await db.platformOrder.update({where:{platformCode_platformOrderId:{platformCode:'amazon',platformOrderId:'same'}},
      data:{items:[],sellerId:'seller-a',status:'SHIPPED'}})
    let calls=0,hook=async()=>{}
    injected['@/lib/sync/adapters/amazon']={amazonAdapter:{fetchOrderDetail:async platformOrderId=>{
      calls++
      await hook()
      return {platformCode:'amazon',platformOrderId,marketplaceId:'us',currency:'USD',
        items:[{sku:'sku',quantity:1,currency:'USD',unitPrice:1,amount:1}]}
    }}}
    const {reviewAmazonOrderDetail}=load('@/lib/sync/order-detail-review')
    const input={orderId:order.id,orderVersion:order.updatedAt,configId:site.id,configVersion:site.updatedAt}
    const run=()=>reviewAmazonOrderDetail('fixture',input)
    assert.equal(await run(),false)
    await db.permission.create({data:{id:'order-edit',code:'order:edit',module:'order',name:'order-edit',displayName:'fixture'}})
    const grant=()=>db.rolePermission.create({data:{roleId:'editor',permissionId:'order-edit'}})
    await grant()
    const setReviewConfig=async credentials=>{
      const changed=await db.platformSyncConfig.update({where:{id:site.id},data:{credentials}})
      input.configVersion=changed.updatedAt
    }
    await setReviewConfig('base64:'+Buffer.from(JSON.stringify(decryptCredentials(site.credentials))).toString('base64'))
    assert.equal(await run(),false)
    assert.equal(calls,0)
    await setReviewConfig(site.credentials)
    assert.equal(await reviewAmazonOrderDetail('second',input),false)
    assert.equal(calls,0)
    hook=()=>db.rolePermission.deleteMany({where:{permissionId:'order-edit'}})
    assert.equal(await run(),false)
    assert.equal(calls,1)
    await grant()
    hook=()=>db.platformSyncConfig.update({where:{id:site.id},data:{isSyncing:true}})
    assert.equal(await run(),false)
    hook=async()=>{}
    const fresh=await db.platformSyncConfig.update({where:{id:site.id},data:{isSyncing:false}})
    assert.equal(await run(),false)
    input.configVersion=fresh.updatedAt
    assert.equal(await run(),true)
    assert.equal(await run(),false)
    assert.equal(calls,3)
    const {profitCoverage:sampleProfit}=load('@/lib/ads/profit-coverage')
    const profitCoverage=async(...args)=>(await sampleProfit(...args)).coverage
    await db.platformAccount.update({where:{id:'a'},data:{accountId:'us'}})
    await db.product.createMany({data:['usd','cny','zero'].map(sku=>({sku,name:sku,images:[],salePrice:10,costPrice:sku==='zero'?0:2,currency:sku==='cny'?'CNY':'USD'}))})
    await db.platformOrder.update({where:{id:order.id},data:{orderedAt:null}})
    assert.deepEqual((await profitCoverage(db,'us','seller-a',[])).orders.period,{start:null,end:null,undated:1})
    await db.platformOrder.update({where:{id:order.id},data:{orderedAt:new Date('2026-01-02T07:59:59Z')}})
    const coverage=await profitCoverage(db,'us','seller-a',['usd','cny','zero','not-in-catalog'].map(sku=>({sku})))
    assert.deepEqual(coverage.orders.period,{start:"2026-01-01",end:"2026-01-01",undated:0})
    assert.deepEqual(coverage.catalog,{total:4,noProduct:1,noCost:1,foreignCurrency:1,referenceUsd:1})
    assert.deepEqual(coverage.skuChecks.map(r=>r.cost),['有美元参考价','成本需换汇','缺参考成本','未匹配商品'])
    assert.ok(coverage.skuChecks.every(r=>r.ledgerStatus==='无台账'))
    const product=await db.product.findFirstOrThrow({where:{sku:'usd'}})
    const compareLedger=async(productId,costPerUnit)=>profitCoverage({
      product:db.product,platformAccount:db.platformAccount,platformOrder:db.platformOrder,overseasInventory:{findMany:async()=>[
        {sku:'usd',asin:'demo',fnsku:'f',productId,costPerUnit}]}
    },'us','seller-a',[{sku:'usd',asin:'demo',fnsku:'f'}])
    const mismatch=await compareLedger('other',product.costPrice)
    assert.deepEqual(mismatch.skuChecks,[{sku:'usd',cost:'有美元参考价',ledgerStatus:'台账映射冲突'}])
    assert.equal(mismatch.candidates.matched,0)
    assert.equal((await compareLedger(product.id,null)).skuChecks[0].ledgerStatus,'缺台账成本')
    assert.equal((await compareLedger(product.id,product.costPrice)).candidates.positiveCost,1)
    console.log('PASS SKU cost gaps and conflicting ledger product IDs without price disclosure')
    const {parseSkuPairs,reviewSkuPairs}=load('@/lib/ads/sku-review')
    const pairs=parseSkuPairs('亚马逊 SKU\tFBA ASIN\tERP SKU\nsource\tB000000001\tusd')
    const liveProduct={sku:'source',asin:'B000000001'}
    const listings={items:[{sku:'source',listingAsin:'B000000001',state:'商品一致'}]}
    assert.deepEqual((await reviewSkuPairs(db,pairs,[liveProduct],listings))[0].issues,[])
    assert.throws(()=>parseSkuPairs('source\tB000000001\tusd\nsource\tB000000001\tcny'))
    assert.ok((await reviewSkuPairs(db,[{...pairs[0],target:'cny'}],[liveProduct],listings))[0].issues.includes('成本需换汇'))
    assert.equal(coverage.orders.noCompletedDetail,1)
    const gapItem={sku:'usd',platformProductId:'B000000001',quantity:1}
    const initialItems=(await db.platformOrder.findUniqueOrThrow({where:{id:order.id}})).items
    const gapReview=async items=>{
      await db.platformOrder.update({where:{id:order.id},data:{items}})
      return (await profitCoverage(db,'us','seller-a',[{sku:'usd',asin:'B000000001'}])).detailReview
    }
    const missingOrder=await gapReview([gapItem,gapItem])
    assert.deepEqual(missingOrder.affected,[{sku:'usd',issues:['订单无本账户已完成利润明细']}])
    assert.equal(missingOrder.completed,0)
    assert.equal(missingOrder.quantities.missing,0)
    assert.deepEqual((await gapReview([gapItem,{...gapItem,platformProductId:'B000000002'}])).affected,[])
    await db.platformOrder.update({where:{id:order.id},data:{items:initialItems}})
    console.log('PASS order without completed calculation marks matching SKU once and excludes conflicting ASIN')
    assert.equal(coverage.orders.missingHeaderFees,1)
    const calc=await db.profitCalculation.create({data:{calculationNo:'review-only',name:'fixture',periodType:'MONTH',
      period:'2026-01',startDate:new Date(0),endDate:new Date(),status:'COMPLETED',totalRevenue:0,totalCost:0,
      totalExpense:0,totalProfit:0,netProfit:0,calculatedBy:'fixture'}})
    const baseDetail={calculationId:calc.id,platformOrderId:order.id,platformType:'AMAZON',platformAccountId:'a',
      sku:'usd',productId:product.id,productCost:2,salesAmount:0,totalIncome:0,totalCost:0,grossProfit:0,netProfit:0,
      totalIncomeCny:0,totalCostCny:0,netProfitCny:0,tags:[],platformFee:0,adFee:0}
    await db.profitDetail.create({data:{...baseDetail,platformAccountId:null,platformFee:null}})
    const unownedOnly=await gapReview([gapItem])
    assert.deepEqual(unownedOnly.affected,missingOrder.affected)
    assert.equal((await profitCoverage(db,'us','seller-a',[])).orders.noCompletedDetail,1)
    await db.platformOrder.update({where:{id:order.id},data:{items:initialItems}})
    await db.profitDetail.createMany({data:[baseDetail,{...baseDetail,adFee:null,productCost:0}]})
    console.log('PASS unassigned profit lines cannot close seller SKU gaps')
    const inspectProfit=seller=>profitCoverage(db,'us',seller,[{sku:'usd',asin:'B000000001'}])
    assert.equal((await sampleProfit(db,'us','wrong',[])).sample,null)
    await db.platformAccount.update({where:{id:'b'},data:{accountId:'us',shopId:'seller-a'}})
    assert.equal((await sampleProfit(db,'us','seller-a',[])).sample,null)
    await db.platformAccount.update({where:{id:'b'},data:{accountId:null,shopId:null}})
    const changingOwner={platformAccount:db.platformAccount,product:db.product,overseasInventory:db.overseasInventory,
      platformOrder:{findMany:async args=>{
        const rows=await db.platformOrder.findMany(args)
        await db.platformAccount.update({where:{id:'a'},data:{shopId:'changed'}})
        return rows
      }}}
    await assert.rejects(sampleProfit(changingOwner,'us','seller-a',[]),/店铺归属已变化/)
    await db.platformAccount.update({where:{id:'a'},data:{shopId:'seller-a'}})
    const sample=(await sampleProfit(db,'us','seller-a',[])).sample
    assert.ok(sample.length>0&&sample.every(r=>r.platformAccountId==='a'&&!('platformFee' in r)))
    const unrelatedOrder=await inspectProfit('seller-a')
    assert.deepEqual(unrelatedOrder.detailReview.affected,[])
    assert.ok(unrelatedOrder.detailReview.reasons.some(r=>r.reason==='订单商品未核实'&&r.count===3))
    const beforeItems=(await db.platformOrder.findUniqueOrThrow({where:{id:order.id}})).items
    await db.platformOrder.update({where:{id:order.id},data:{items:[{sku:'other-sku',quantity:1}]}})
    const outside=await inspectProfit('seller-a')
    assert.deepEqual(outside.detailReview.affected,[])
    assert.equal(outside.detailReview.reasons.find(r=>r.reason==='利润 SKU 未出现在订单中')?.count,2)
    await db.platformOrder.update({where:{id:order.id},data:{items:[{sku:'usd',platformProductId:'B000000001',quantity:1}]}})
    const audit=await inspectProfit('seller-a')
    assert.equal(audit.detailReview.completed,3)
    assert.deepEqual(audit.detailReview.quantities,{matched:0,different:1,unknown:0,missing:0})
    assert.equal(audit.detailReview.reasons.find(r=>r.reason==='批次与订单数量不符').count,2)
    assert.equal((await inspectProfit('wrong')).detailReview.quantities.different,0)
    console.log('PASS batch counts exclude unbound and cross-account rows')
    assert.equal(audit.orders.unverifiedDetails,3)
    const reasonMap=new Map(audit.detailReview.reasons.map(r=>[r.reason,r.count]))
    assert.equal(reasonMap.get('缺广告费分摊'),1)
    assert.equal(reasonMap.get('缺平台费'),1)
    assert.equal(reasonMap.get('缺有效商品成本'),1)
    assert.equal(reasonMap.get('订单费用不完整'),3)
    assert.equal(audit.detailReview.affected.length,1)
    assert.ok(!audit.detailReview.affected[0].issues.includes('缺平台费'))
    assert.deepEqual((await inspectProfit('wrong')).detailReview.affected,[])
    await db.platformOrder.update({where:{id:order.id},data:{items:[
      {sku:'usd',platformProductId:'B000000001',quantity:2},{sku:'zero',platformProductId:'B000000002',quantity:1}]}})
    const checkMissing=asin=>profitCoverage(db,'us','seller-a',[{sku:'usd',asin:'B000000001'},{sku:'zero',asin}])
    const missingDetail=(await checkMissing('B000000002')).detailReview
    assert.deepEqual(missingDetail.quantities,{matched:1,different:0,unknown:0,missing:1})
    assert.deepEqual(missingDetail.affected.find(r=>r.sku==='zero').issues,['批次缺利润行'])
    assert.ok(!(await checkMissing('B000000003')).detailReview.affected.some(r=>r.sku==='zero'))
    assert.equal(missingDetail.overlap.orders,0)
    const {id:oldCalcId,...copyCalc}=calc
    const later=await db.profitCalculation.create({data:{...copyCalc,calculationNo:'recalculated',status:'DRAFT'}})
    await db.profitDetail.create({data:{...baseDetail,quantity:2,calculationId:later.id}})
    assert.equal((await inspectProfit('seller-a')).detailReview.overlap.orders,0)
    const sampleLines=async()=>(await sampleProfit(db,'us','seller-a',[])).sample.flatMap(o=>o.profitDetails).length
    assert.equal(await sampleLines(),(await inspectProfit('seller-a')).detailReview.completed)
    await db.profitCalculation.update({where:{id:later.id},data:{status:'COMPLETED'}})
    const repeated=(await inspectProfit('seller-a')).detailReview
    assert.equal(await sampleLines(),repeated.completed)
    assert.deepEqual(repeated.overlap,{orders:1,orderSkus:1})
    assert.deepEqual(repeated.adAllocation,{invalid:0,zero:3,missing:1,positive:0,negative:0,unknown:1,same:0,changed:0})
    assert.equal(repeated.reasons.find(r=>r.reason==='多个核算批次').count,3)
    assert.equal((await inspectProfit('other')).detailReview.overlap.orders,0)
    const headers={platformFee:order.platformFee,commissionFee:order.commissionFee}
    await db.platformOrder.update({where:{id:order.id},data:{platformFee:0.1,commissionFee:0.2,
      items:[{sku:'usd',platformProductId:'B000000001',quantity:2}]}})
    const adjust=platformFee=>db.profitDetail.updateMany({where:{calculationId:later.id},data:{platformFee}})
    await adjust(.3)
    await db.platformOrder.update({where:{id:order.id},data:{subtotal:baseDetail.salesAmount}})
    const revenue=(await inspectProfit('seller-a')).detailReview.revenueChecks
    assert.deepEqual(revenue.sales,{equal:1,different:0,excluded:1})
    assert.equal(revenue.income.excluded,1)
    const checkExclusions=async(expected)=>{
      const {adExclusions,adBatches}= (await inspectProfit('seller-a')).detailReview
      assert.deepEqual(adExclusions,{scope:1,currency:0,quantity:0,identity:0,product:0,...expected})
      assert.equal(Object.values(adExclusions).reduce((a,b)=>a+b,0),adBatches.excluded)
    }
    await checkExclusions({})
    const changeLater=data=>db.profitDetail.updateMany({where:{calculationId:later.id},data})
    await changeLater({currency:'CAD',quantity:3,productId:null})
    await checkExclusions({currency:1})
    await changeLater({currency:'USD'})
    await checkExclusions({quantity:1})
    await changeLater({quantity:2})
    await checkExclusions({product:1})
    await db.platformOrder.update({where:{id:order.id},data:{items:[{sku:'usd',platformProductId:'B000000002',quantity:2}]}})
    await checkExclusions({identity:1})
    await db.platformOrder.update({where:{id:order.id},data:{items:[{sku:'usd',platformProductId:'B000000001',quantity:2}]}})
    await changeLater({productId:product.id})
    console.log('PASS ad batch exclusion priority and conservation')
    assert.deepEqual((await inspectProfit('seller-a')).detailReview.adBatches,{zero:1,excluded:1,positive:0,missing:0,review:0})
    assert.deepEqual((await inspectProfit('other')).detailReview.adBatches,{zero:0,excluded:0,positive:0,missing:0,review:0})
    assert.equal((await inspectProfit('other')).detailReview.revenueChecks.sales.equal,0)
    await db.platformOrder.update({where:{id:order.id},data:{subtotal:5,totalAmount:6}})
    const mismatchReview=(await inspectProfit('seller-a')).detailReview
    for(const reason of ['所在批次销售额与订单小计不符','所在批次收入与订单总额不符']){
      assert.equal(mismatchReview.reasons.find(r=>r.reason===reason).count,1)
      assert.deepEqual(mismatchReview.affected.filter(r=>r.issues.includes(reason)).map(r=>r.sku),['usd'])
    }
    assert.deepEqual((await inspectProfit('other')).detailReview.affected,[])
    await db.platformOrder.update({where:{id:order.id},data:{subtotal:order.subtotal,totalAmount:order.totalAmount}})
    assert.deepEqual((await inspectProfit('seller-a')).detailReview.feeChecks,
      {platformOnly:0,withCommission:1,both:0,neither:0,excluded:1})
    await adjust(.31)
    const anomaly=(await inspectProfit('seller-a')).detailReview
    assert.equal(anomaly.feeChecks.neither,1)
    assert.equal(anomaly.reasons.find(r=>r.reason==='批次平台费待核对').count,1)
    assert.equal((await inspectProfit('other')).detailReview.feeChecks.excluded,0)
    await adjust(-.3)
    const reversal=(await inspectProfit('seller-a')).detailReview
    assert.equal(reversal.feeChecks.excluded,2)
    assert.equal(reversal.reasons.find(r=>r.reason==='费用方向待核对').count,1)
    assert.equal(reversal.feeChecks.neither,0)
    await db.profitDetail.deleteMany({where:{calculationId:calc.id,platformAccountId:null}})
    await db.profitDetail.updateMany({where:{calculationId:calc.id},data:{adFee:.1}})
    const allocate=adFee=>db.profitDetail.updateMany({where:{calculationId:later.id},data:{adFee}})
    await allocate(.2)
    assert.equal((await inspectProfit('seller-a')).detailReview.adBatches.positive,2)
    assert.equal((await inspectProfit('seller-a')).detailReview.adAllocation.same,1)
    const invalidBatch=await db.profitCalculation.create({data:{...copyCalc,calculationNo:'incomplete'}})
    await db.profitDetail.create({data:{...baseDetail,quantity:2,calculationId:invalidBatch.id,adFee:null}})
    const incomplete=(await inspectProfit('seller-a')).detailReview.adAllocation
    assert.equal(incomplete.unknown,1)
    assert.equal(incomplete.same,0)
    await db.profitCalculation.delete({where:{id:invalidBatch.id}})
    await allocate(.21)
    const changedAds=(await inspectProfit('seller-a')).detailReview
    assert.equal(changedAds.adAllocation.changed,1)
    assert.equal(changedAds.reasons.find(r=>r.reason==='跨批次广告费不一致').count,3)
    assert.equal((await inspectProfit('other')).detailReview.adAllocation.changed,0)
    await allocate(-.2)
    const reverseAds=(await inspectProfit('seller-a')).detailReview.adAllocation
    assert.equal(reverseAds.unknown,1)
    assert.equal(reverseAds.negative,1)
    const reversalSummary=(await inspectProfit('seller-a')).detailReview
    assert.deepEqual(reversalSummary.adReview,{negative:1,invalid:0,currency:0})
    assert.equal(reversalSummary.adBatches.review,1)
    assert.ok(reversalSummary.affected.some(item=>item.sku==='usd'&&item.issues.includes('广告费方向待核对')))
    console.log('PASS split ad charges, recalculation differences and reversal isolation')
    await db.platformOrder.update({where:{id:order.id},data:headers})
    console.log('PASS fee basis by order and completed batch, mixed accounts excluded')
    await db.profitCalculation.delete({where:{id:later.id}})
    console.log('PASS completed batch overlap ignores split lines, drafts and unrelated accounts')
    console.log('PASS missing batch line attaches only to verified order SKU and ASIN')
    await db.platformOrder.update({where:{id:order.id},data:{items:beforeItems}})
    await db.profitCalculation.delete({where:{id:calc.id}})
    console.log('PASS profit issue counts, zero fees and seller isolation')
    console.log('PASS profit gaps distinguish missing, currency, zero and absent settlement')
    console.log('PASS seller owner, permission withdrawal, stale configuration and audited order fill')
    let inventoryHook=async()=>{}
    const inventoryRows=[{platformCode:'amazon',marketplaceId:'us',sku:'inventory-test',availableQty:7}]
    injected['@/lib/sync/registry']={platformRegistry:{get:()=>({fetchInventorySnapshots:async()=>{
      await inventoryHook()
      return inventoryRows
    }})}}
    const {executeSnapshotSync}=load('@/lib/sync/inventory-sync')
    const mirror=()=>executeSnapshotSync('amazon','fbaInventory','manual','us')
    const stockWhere={platformCode:'amazon',marketplaceId:'us'}
    await db.platformAccount.update({where:{id:'a'},data:{accountId:'us'}})
    inventoryHook=()=>db.platformSyncConfig.update({where:{id:site.id},data:{syncIntervalMin:42}})
    assert.equal((await mirror()).status,'failed')
    assert.equal(await db.platformInventorySnapshot.count({where:stockWhere}),0)
    inventoryHook=()=>db.platformAccount.update({where:{id:'a'},data:{isActive:false}})
    assert.equal((await mirror()).status,'failed')
    assert.equal(await db.platformInventorySnapshot.count({where:stockWhere}),0)
    await db.platformAccount.update({where:{id:'a'},data:{isActive:true}})
    inventoryHook=async()=>{throw Error('SP-API HTTP 429 private-inventory-marker')}
    const limited=await mirror()
    assert.equal(limited.status,'failed')
    assert.match(limited.errors[0],/请求受限/)
    assert.equal((await db.platformSyncLog.findUniqueOrThrow({where:{id:limited.logId}})).errorMessage,limited.errors[0])
    assert.ok(!JSON.stringify(limited).includes('private-inventory-marker'))
    assert.equal((await db.platformSyncConfig.findUniqueOrThrow({where:{id:site.id}})).isSyncing,false)
    console.log('PASS FBA throttling reports safe reason and releases lock')
    inventoryHook=async()=>{}
    assert.equal((await mirror()).status,'success')
    const firstStock=await db.platformInventorySnapshot.findFirstOrThrow({where:stockWhere})
    assert.equal(firstStock.fcDetail.platformAccountId,'a')
    inventoryRows[0].availableQty=19
    let pendingStock
    await db.$transaction(async tx=>{
      const [{pid}]=await tx.$queryRawUnsafe('SELECT pg_backend_pid() AS pid')
      await tx.platformAccount.update({where:{id:'a'},data:{isActive:false}})
      pendingStock=mirror()
      await waitForShare(pid)
    },{timeout:8000})
    assert.equal((await pendingStock).status,'failed')
    assert.equal((await db.platformInventorySnapshot.findUniqueOrThrow({where:{id:firstStock.id}})).availableQty,7)
    await db.platformAccount.update({where:{id:'a'},data:{isActive:true}})
    console.log('PASS FBA in-flight deactivation protects previous stock')
    await db.platformInventorySnapshot.create({data:{...stockWhere,sku:'unknown-owner'}})
    assert.equal((await mirror()).status,'failed')
    assert.equal((await db.platformInventorySnapshot.findUniqueOrThrow({where:{id:firstStock.id}})).availableQty,7)
    assert.equal(await db.platformInventorySnapshot.count({where:stockWhere}),2)
    console.log('PASS FBA config version, scoped snapshot and unknown owner protection')
    delete process.env.ENCRYPTION_KEY
    console.log('PASS private sync configuration, migration, no-key refusal and blank credential preservation')
  }
  {
    const key={platformCode:'amazon',marketplaceId:'ATVPDKIKX0DER'}
    const header={...key,platformOrderId:'retry-fixture',status:'SHIPPED',createdAt:new Date(),customer:{},currency:'USD',totalAmount:1,paidAmount:1,items:[]}
    const config=await db.platformSyncConfig.create({data:{...key,platformName:'fixture',credentials:{},enabled:true}})
    const stale=await db.syncJob.create({data:{...key,resource:'listings',isRunning:true,lastRunAt:new Date(0)}})
    let calls=0,emptyPage=false,platformFailure=false
    injected['@/lib/sync/registry']={platformRegistry:{get:()=>({orderKind:'RETAIL',fetchOrders:async p=>{
      calls++
      if(platformFailure)throw Error('SP-API GET HTTP 403 private-fixture-marker')
      if(calls===7)await db.platformAccount.update({where:{id:owner.id},data:{accountName:'changed'}})
      if(calls===8)await db.platformSyncConfig.update({where:{id:config.id},data:{syncIntervalMin:98}})
      if(calls===6)await db.platformSyncConfig.update({where:{id:config.id},data:{syncIntervalMin:99}})
      p.hasMore=p.page===1
      return p.hasMore||emptyPage?[]:[header]
    }})}}
    const owner=await db.platformAccount.create({data:{platformType:'AMAZON',platformName:'fixture',accountName:'fixture',accountId:key.marketplaceId,shopId:'OWNER',isActive:true,isTest:false}})
    process.env.ENCRYPTION_KEY=require('crypto').randomBytes(32).toString('hex')
    const secrets=load('@/lib/crypto-utils')
    const encrypted=secrets.encrypt(require('crypto').randomUUID())
    await db.adAccount.update({where:{id:'a'},data:{...key,isActive:true,deletedAt:null,platformAccountId:null,
      externalId:'fixture',clientId:encrypted,clientSecret:encrypted,refreshToken:encrypted}})
    await db.platformAccount.update({where:{id:owner.id},data:{shopId:key.marketplaceId}})
    await db.platformSyncConfig.update({where:{id:config.id},data:{credentials:{lwaRefreshToken:require('crypto').randomUUID()}}})
    let seller='OTHER',hook=async()=>{}
    injected['@/lib/ads/live-read']={usSession:async()=>({sellerId:'OWNER'})}
    injected['@/lib/sync/adapters/amazon']={amazonAdapter:{fetchUsFinanceAudit:async()=>{await hook();return [{seller}]}}}
    const bind=()=>load('@/lib/sync/us-owner').bindUsOwner('fixture')
    const mode=process.env.NODE_ENV
    const bindApi=load('@/app/api/v1/ads/accounts/bind-us/route')
    const bindVersion=(await db.adAccount.findUniqueOrThrow({where:{id:'a'}})).updatedAt.toISOString()
    const bindingRead=()=>bindApi.GET(new NextRequest('http://localhost:3001/api/v1/ads/accounts/bind-us?id=a',{headers:{host:'localhost:3001'}}))
    const requestBind=(id='a',origin='http://localhost:3001')=>bindApi.POST(new NextRequest('http://localhost:3001/api/v1/ads/accounts/bind-us',{
      method:'POST',headers:{origin,host:'localhost:3001','content-type':'application/json'},body:JSON.stringify({id,version:bindVersion,confirm:true})}))
    process.env.NODE_ENV='production'
    assert.equal((await requestBind()).status,404)
    process.env.NODE_ENV='development'
    assert.equal((await requestBind('a','https://example.org')).status,403)
    assert.equal((await requestBind()).status,403)
    await assert.rejects(bind(),/无维护权限/)
    await db.userRole.create({data:{userId:'fixture',roleId:'global'}})
    await assert.rejects(bind(),/同步进行中/)
    await db.syncJob.update({where:{id:stale.id},data:{isRunning:false}})
    await assert.rejects(bind(),/财务归属/)
    seller='OWNER'
    hook=()=>db.platformSyncConfig.update({where:{id:config.id},data:{syncIntervalMin:7}})
    await assert.rejects(bind(),/配置已变化/)
    hook=async()=>{}
    const readShop=()=>db.platformAccount.findUniqueOrThrow({where:{id:owner.id}})
    assert.equal((await readShop()).shopId,key.marketplaceId)
    await db.$executeRawUnsafe("ALTER TABLE audit_logs ADD CONSTRAINT fixture_block_owner CHECK (action <> 'BIND_US_OWNER')")
    await assert.rejects(bind())
    assert.equal((await readShop()).shopId,key.marketplaceId)
    assert.equal((await db.adAccount.findUniqueOrThrow({where:{id:'a'}})).platformAccountId,null)
    await db.$executeRawUnsafe('ALTER TABLE audit_logs DROP CONSTRAINT fixture_block_owner')
    assert.equal((await (await bindingRead()).json()).message,'尚未绑定店铺')
    assert.equal((await requestBind('different')).status,409)
    assert.equal((await requestBind()).status,200)
    assert.equal((await requestBind()).status,409)
    assert.match((await (await bindingRead()).json()).message,/店铺已绑定/)
    {
      const version=(await db.adAccount.findUniqueOrThrow({where:{id:'a'}})).updatedAt.toISOString()
      const register=(v=version)=>bindApi.POST(new NextRequest('http://localhost:3001/api/v1/ads/accounts/bind-us',{
        method:'POST',headers:{origin:'http://localhost:3001',host:'localhost:3001','content-type':'application/json'},
        body:JSON.stringify({id:'a',version:v,confirm:true,action:'registerScope'})}))
      delete process.env.ADS_SCOPE_REGISTER_DEV
      assert.equal((await register()).status,404)
      process.env.ADS_SCOPE_REGISTER_DEV='1'
      assert.equal((await register('2000-01-01T00:00:00.000Z')).status,409)
      await db.$executeRawUnsafe("ALTER TABLE audit_logs ADD CONSTRAINT fixture_block_scope CHECK (action <> 'REGISTER_AD_SCOPE')")
      assert.equal((await register()).status,409)
      const where={code:'ads:account:a'}
      assert.equal(await db.permission.count({where}),0)
      await db.$executeRawUnsafe('ALTER TABLE audit_logs DROP CONSTRAINT fixture_block_scope')
      assert.equal((await register()).status,200)
      assert.equal((await register()).status,200)
      assert.equal(await db.auditLog.count({where:{action:'REGISTER_AD_SCOPE'}}),1)
      assert.deepEqual((await db.permission.findUniqueOrThrow({where,include:{roles:true}})).roles,[])
      await db.permission.delete({where})
      delete process.env.ADS_SCOPE_REGISTER_DEV
    }
    if(mode===undefined)delete process.env.NODE_ENV
    else process.env.NODE_ENV=mode
    const backup=await db.auditLog.findFirstOrThrow({where:{action:'BIND_US_OWNER'}})
    assert.deepEqual(backup.details.priorBinding,{shopState:'market',linked:false,hadSeller:false,hadMarket:false})
    assert.deepEqual(await bind(),{changed:false})
    assert.equal((await readShop()).shopId,'OWNER')
    assert.equal(await db.auditLog.count({where:{action:'BIND_US_OWNER'}}),1)
    const sealed=(await db.platformSyncConfig.findUniqueOrThrow({where:{id:config.id}})).credentials
    assert.equal(typeof sealed,'string')
    assert.equal(secrets.decryptCredentials(sealed).sellerId,'OWNER')
    const {verifiedSealedConfig}=load('@/lib/sync/config-security')
    const decodedOwner=secrets.decryptCredentials(sealed)
    const noMarket={...decodedOwner}
    delete noMarket.marketplaceId
    await db.platformSyncConfig.update({where:{id:config.id},data:{credentials:secrets.encryptCredentials(noMarket)}})
    assert.equal(await load('@/lib/sync/us-owner').usBindingState('fixture','a'),'review')
    assert.deepEqual(await bind(),{changed:true})
    assert.equal(await load('@/lib/sync/us-owner').usBindingState('fixture','a'),'verified')
    const wrapped='base64:'+Buffer.from(JSON.stringify(decodedOwner)).toString('base64')
    assert.equal(verifiedSealedConfig(wrapped,decodedOwner),false)
    assert.equal(verifiedSealedConfig(sealed,{...decodedOwner,sellerId:'OTHER'}),false)
    assert.equal(verifiedSealedConfig(sealed,decodedOwner),true)
    await db.platformSyncConfig.update({where:{id:config.id},data:{credentials:wrapped}})
    assert.deepEqual(await bind(),{changed:true})
    const upgraded=(await db.platformSyncConfig.findUniqueOrThrow({where:{id:config.id}})).credentials
    assert.equal(verifiedSealedConfig(upgraded,decodedOwner),true)
    assert.deepEqual(await bind(),{changed:false})
    {
      const {ownerFreshness,ownerFingerprint}=load('@/lib/ads/owner-freshness')
      const now=new Date('2026-03-19T12:00:00Z')
      const orderWindow={startDate:'2026-03-05',endDate:'2026-03-11',shipped:0,sampled:0}
      const previousOrderWindow={startDate:'2026-03-04',endDate:'2026-03-10',shipped:0,sampled:0}
      const freshness=()=>ownerFreshness(db,'unrelated','a',now)
      assert.equal(await freshness(),null)
      const {archiveDay,canReadDay}=load('@/lib/ads/day-archive')
      await assert.rejects(db.$transaction(async tx=>{
        const row=await tx.adAccount.update({where:{id:'a'},data:{externalId:'42'}})
        const origin={account:'a',version:row.updatedAt.toISOString(),client:'fixture',profile:'42',day:'2026-03-15',actor:'fixture',report:'one'}
        const line={campaignId:'1',campaignName:'sample',adGroupId:'2',adGroupName:'group',searchTerm:'test',clicks:1,impressions:8,cost:1,purchases7d:0,sales7d:0}
        const record=await archiveDay(tx,origin,[line],async()=>true)
        assert.equal(record.created,true)
        assert.deepEqual(await archiveDay(tx,{...origin,report:'two'},[line],async()=>true),{...record,created:false})
        assert.equal(await tx.adReport.count({where:{id:record.id,reportType:'SEARCH_TERM'}}),0)
        assert.equal((await archiveDay(tx,{...origin,report:'three'},[{...line,cost:2}],async()=>true)).created,true)
        await tx.auditLog.deleteMany({where:{entityId:record.id}})
        await assert.rejects(archiveDay(tx,origin,[line],async()=>true),/复核失败/)
        let checks=0
        await archiveDay(tx,origin,[{...line,cost:3}],async()=>++checks===1)
      }),/单日归档复核失败/)
      assert.equal(await db.adReport.count({where:{reportType:'SP_DAY'}}),0)
      console.log('PASS daily isolation, replay, revision, missing audit and withdrawal rollback')
      {
        const before=await db.adAccount.findUniqueOrThrow({where:{id:'a'}})
        await db.adAccount.update({where:{id:'a'},data:{externalId:'42'}})
        await db.user.create({data:{id:'day-reviewer',email:'day@example.invalid',isApproved:true}})
        await db.userRole.create({data:{roleId:'global',userId:'day-reviewer'}})
        const g=load('@/lib/ads/report-grant')
        const pending=await g.requestReportGrant(db,'fixture','daily',{accountId:'a',approver:'day-reviewer',
          startsAt:new Date(Date.now()-5000).toISOString(),expiresAt:new Date(Date.now()+60000).toISOString()})
        const approved=await g.decideReportGrant(db,'day-reviewer','daily',pending,'APPROVE')
        const {dayScope,daySnapshot}=load('@/lib/ads/report-v1')
        let step='pending'
        injected['@/lib/ads/day-report']={dailyReport:async(c,day,id,v,capture,revision)=>{
          assert.equal(revision,approved)
          if(step==='checkpoint')throw Error('报表断点无法核验：private-fixture')
          if(step==='pending')return {status:'pending',state:'queued',retrySeconds:60}
          const rows=[{campaignId:'1',campaignName:'sample',adGroupId:'2',adGroupName:'group',searchTerm:'test',clicks:1,impressions:8,cost:step==='revoke'?2:1,purchases7d:0,sales7d:0}]
          if(step==='empty')rows.length=0
          const {digest}=daySnapshot(dayScope(id,v,c.clientId,c.externalId,day),rows)
          if(step==='revoke')await g.decideReportGrant(db,'fixture','daily',approved,'REVOKE')
          await capture({day,digest:step==='wrong'?'bad':digest,rows,report:'fixture-day'})
          return {status:'ready',dayDigest:digest}
        }}
        const {runScheduledDay}=load('@/lib/ads/day-schedule')
        const schedule=()=>runScheduledDay(db,'daily',approved,'yesterday')
        await assert.rejects(runScheduledDay(db,'daily',pending,'yesterday'),/委托版本/)
        assert.equal((await schedule()).status,'pending')
        await assert.rejects(runScheduledDay(db,'daily',approved,'today','2000-01-01'),/期间变化/)
        const vars=['ADS_REPORT_TICK_DEV','ADS_REPORT_TICK_TOKEN','ADS_REPORT_GRANT_ID','ADS_REPORT_GRANT_DIGEST','ADS_REPORT_DAY_DEV','ADS_REPORT_WINDOW']
        const savedEnv=vars.map(k=>process.env[k])
        try{
          Object.assign(process.env,{ADS_REPORT_TICK_DEV:'1',ADS_REPORT_TICK_TOKEN:require('crypto').randomBytes(32).toString('hex'),ADS_REPORT_GRANT_ID:'daily',
            ADS_REPORT_GRANT_DIGEST:approved,ADS_REPORT_WINDOW:'yesterday',ADS_REPORT_DAY_DEV:'0'})
          const post=load('@/app/api/external/ads-report-tick/route').POST
          const send=async(url,opts)=>post(new NextRequest(url,{...opts,headers:{...opts.headers,host:'127.0.0.1:3001'}}))
          const runTick=()=>require('../scripts/ads-report-tick.cjs').tick(send)
          await assert.rejects(runTick(),/configuration/)
          process.env.ADS_REPORT_DAY_DEV='1'
          assert.equal(await runTick().catch(e=>'failed '+e.message),'queued 60')
          step='checkpoint'
          await assert.rejects(runTick(),e=>e.message==='checkpoint')
          step='pending'
          console.log('PASS daily tick opt-in, host scope and Pacific period guard')
        }finally{
          vars.forEach((k,i)=>{if(savedEnv[i]===undefined)delete process.env[k];else process.env[k]=savedEnv[i]})
        }
        step='empty'
        assert.deepEqual(await schedule(),{status:'ready',empty:true,reused:false})
        assert.deepEqual(await schedule(),{status:'ready',empty:true,reused:true})
        assert.equal(await db.adReport.count({where:{reportType:'SP_DAY'}}),0)
        step='wrong'
        await assert.rejects(schedule(),/明细版本/)
        step='ready'
        assert.equal((await schedule()).reused,false)
        assert.equal((await schedule()).reused,true)
        step='revoke'
        await assert.rejects(schedule(),/归档条件/)
        assert.equal(await db.adReport.count({where:{reportType:'SP_DAY'}}),1)
        assert.equal(await db.auditLog.count({where:{action:'SCHEDULE_DAY'}}),1)
        delete injected['@/lib/ads/day-report']
        await db.adAccount.update({where:{id:'a'},data:{externalId:before.externalId,updatedAt:before.updatedAt}})
        console.log('PASS daily schedule approval, digest, pending, replay and mid-flight withdrawal')
      }
      const {accountPermission,ownerGrants,ownerCapabilities}=load('@/lib/ads/account-permission')
      const inspectRights=async()=>ownerCapabilities(await ownerGrants(db,'unrelated','a'))
      assert.deepEqual(await inspectRights(),{scoped:false,orders:false,stock:false,finance:false,compareStock:false})
      const stamp=(await db.adAccount.findUniqueOrThrow({where:{id:'a'}})).updatedAt.toISOString()
      await db.$transaction(async tx=>{
        assert.equal(await accountPermission(tx,'other',stamp,'register'),'blocked')
        assert.equal(await accountPermission(tx,'a','obsolete','register'),'blocked')
        assert.equal(await accountPermission(tx,'a',stamp),'missing')
        const collision=await tx.permission.create({data:{code:'fixture:unrelated',module:'fixture',name:'ads:account:a',displayName:'fixture'}})
        assert.equal(await accountPermission(tx,'a',stamp,'register'),'conflict')
        assert.equal(await tx.permission.count({where:{code:'ads:account:a'}}),0)
        assert.equal((await tx.permission.findUniqueOrThrow({where:{id:collision.id}})).code,'fixture:unrelated')
        await tx.permission.delete({where:{id:collision.id}})
        assert.equal(await accountPermission(tx,'a',stamp,'register'),'created')
        assert.equal(await accountPermission(tx,'a',stamp,'register'),'present')
        const where={code:'ads:account:a'}
        const item=await tx.permission.update({where,data:{isActive:false},include:{roles:true}})
        assert.deepEqual(item.roles,[])
        assert.equal(await accountPermission(tx,'a',stamp,'register'),'conflict')
        await tx.permission.delete({where})
      },{isolationLevel:'Serializable'})
      assert.equal(await freshness(),null)
      console.log('PASS account scope catalogue idempotent, no grant, disabled preserved')
      assert.equal(await canReadDay(db,'fixture','a',stamp),false)
      for(const code of ['ads:account:a','inventory:list','order:list']){
        await db.permission.create({data:{id:code,code,module:'fixture',name:code,displayName:code}})
        await db.rolePermission.create({data:{roleId:'editor',permissionId:code}})
        if(code==='inventory:list'){
          assert.deepEqual(await inspectRights(),{scoped:true,orders:false,stock:true,finance:false,compareStock:false})
          assert.deepEqual(await freshness(),{stockSyncedAt:null})
          assert.equal(await ownerFreshness(db,'unrelated','a',now,orderWindow),null)
        }
      }
      assert.equal(await canReadDay(db,'unrelated','a',stamp),true)
      assert.equal(await canReadDay(db,'unrelated','a',new Date(0).toISOString()),false)
      assert.equal(await canReadDay(db,'day-reviewer','a',stamp),false)
      {
        const {readDay}=load('@/lib/ads/day-archive')
        await assert.rejects(db.$transaction(async tx=>{
          const row=await tx.adAccount.update({where:{id:'a'},data:{externalId:'42'}})
          const version=row.updatedAt.toISOString()
          const origin={account:'a',version,client:secrets.decrypt(row.clientId),profile:'42',day:'2026-03-15',actor:'fixture',report:'fixture-origin'}
          const line={campaignId:'1',campaignName:'sample',adGroupId:'2',adGroupName:'group',searchTerm:'test',clicks:1,impressions:8,cost:1,purchases7d:0,sales7d:0}
          const {id}=await archiveDay(tx,origin,[line],async()=>true)
          const read=()=>readDay(tx,'unrelated','a',version,id)
          const {dayVersions,latestDay}=load('@/lib/ads/day-archive')
          const {dailyArchiveStatus}=load('@/lib/ads/day-archive')
          const status=(digest=id.slice(4),user='unrelated',day=origin.day)=>dailyArchiveStatus(tx,user,'a',version,day,digest)
          assert.equal(await status(),'verified')
          assert.equal(await status(undefined,'day-reviewer'),undefined)
          const dailyApi=load('@/lib/ads/report-v1')
          const emptyDigest=dailyApi.daySnapshot(dailyApi.dayScope(origin.account,version,origin.client,origin.profile,origin.day),[]).digest
          assert.equal(await status(emptyDigest),'different')
          assert.equal(await status(emptyDigest,'day-reviewer'),undefined)
          assert.equal(await status('a'.repeat(64)),'different')
          assert.equal(await status('a'.repeat(64),'unrelated','2026-03-14'),'missing')
          assert.equal(await status(undefined,'unrelated','2026-03-14'),'unverified')
          const latest=(today,user='unrelated')=>latestDay(tx,user,'a',version,today)
          assert.deepEqual(await latest('2026-04-13'),{day:origin.day})
          assert.deepEqual(await latest('2026-04-14'),{day:null})
          assert.deepEqual(await latest('2026-03-14'),{day:null})
          assert.equal(await latest(origin.day,'day-reviewer'),null)
          assert.equal(await latest('2026-02-30'),null)
          const versions=(page=1,day=origin.day,user='unrelated')=>dayVersions(tx,user,'a',version,day,page)
          assert.equal((await versions()).versions[0].digest,id.slice(4))
          assert.equal((await read()).archivedAt,(await versions()).versions[0].at)
          assert.equal(await versions(1,origin.day,'day-reviewer'),null)
          assert.equal(await versions(1,'2026-02-30'),null)
          assert.deepEqual((await versions(1,'2026-03-14')).versions,[])
          for(let cost=2;cost<=6;cost++)await archiveDay(tx,{...origin,report:'revision-'+cost},[{...line,cost}],async()=>true)
          const first=await versions(),next=await versions(2)
          assert.equal(first.more,true)
          assert.equal(next.more,false)
          assert.equal(new Set([...first.versions,...next.versions].map(v=>v.digest)).size,6)
          assert.ok(!JSON.stringify(first).includes('fixture-origin'))
          const {dayWorkbench,dayInbox}=load('@/lib/ads/day-workbench')
          const diff={account:'a',version,day:origin.day,base:id.slice(4),digest:first.versions.concat(next.versions).find(v=>v.digest!==id.slice(4)).digest}
          const operations=patch=>dayWorkbench(tx,'unrelated',{...diff,...patch})
          await assert.rejects(operations({action:'list'}),/不可用/)
          await tx.role.update({where:{id:'editor'},data:{name:'ops'}})
          const permission=await tx.permission.upsert({where:{code:'workbench:view'},create:{code:'workbench:view',name:'workbench:view',module:'workbench',displayName:'fixture'},update:{}})
          await tx.rolePermission.create({data:{roleId:'editor',permissionId:permission.id}})
          const add=()=>operations({action:'add',terms:['test']})
          const [task]=await add()
          assert.equal(task.status,'TODO')
          const inbox=()=>dayInbox(tx,'unrelated',1)
          assert.deepEqual((await inbox()).tasks,[task])
          assert.deepEqual((await inbox()).scope,diff)
          assert.equal((await inbox()).completed,0)
          const inaccessible=await tx.workbenchItem.create({data:{kind:'ADS_DAY',creatorId:'unrelated',note:'invalid',title:'private',
            updatedAt:new Date(Date.now()+60000)}})
          assert.deepEqual(await inbox(),{unavailable:true,tasks:[],more:true})
          assert.deepEqual((await dayInbox(tx,'unrelated',2)).tasks,[task])
          await tx.workbenchItem.delete({where:{id:inaccessible.id}})
          console.log('PASS invalid personal batch hides details and leaves next batch reachable')
          assert.deepEqual((await dayInbox(tx,'day-reviewer',1)).tasks,[])
          assert.deepEqual(await add(),[task])
          assert.equal(await tx.auditLog.count({where:{entityId:task.id,action:'ADS_DAY_ADD'}}),1)
          await assert.rejects(operations({action:'add',terms:['test','unknown']}))
          const review={action:'review',id:task.id,revision:1,outcome:'观察'}
          assert.equal((await operations(review))[0].status,'ACTIVE')
          await assert.rejects(operations(review),/复核已变化/)
          await assert.rejects(operations({...review,revision:2}),/复核已变化/)
          assert.equal((await operations({action:'list'}))[0].revision,2)
          const recheck={...review,revision:2,outcome:'需复查'}
          assert.equal((await operations(recheck))[0].status,'BLOCKED')
          await assert.rejects(operations({...recheck,revision:3}),/复核已变化/)
          assert.equal(await tx.auditLog.count({where:{entityId:task.id,action:'ADS_DAY_REVIEW'}}),2)
          console.log('PASS identical daily review preserves revision and audit count')
          assert.equal((await operations({...review,revision:3,outcome:'已核对'}))[0].status,'DONE')
          assert.deepEqual((await inbox()).tasks,[])
          await assert.rejects(operations({...review,revision:4}),/复核已变化/)
          await assert.rejects(dayWorkbench(tx,'day-reviewer',{...diff,action:'list'}),/不可用/)
          console.log('PASS daily personal workbench replay, stale review, completion and actor boundaries')
          const pair=await archiveDay(tx,{...origin,report:'pair'},[{...line,cost:7},{...line,searchTerm:'another'}],async()=>true)
          const multi=patch=>operations({digest:pair.id.slice(4),...patch})
          const entries=await multi({action:'add',terms:['test','another']})
          const items=entries.map(({id,revision})=>({id,revision}))
          const batch={action:'batchReview',items,outcome:'观察'}
          assert.equal(entries.length,2)
          await assert.rejects(multi({...batch,items:[items[0],items[0]]}),/无效/)
          await assert.rejects(multi({...batch,items:[items[0],{...items[1],revision:7}]}),/已变化/)
          assert.deepEqual(await multi({action:'list'}),entries)
          const updated=await multi(batch)
          assert.deepEqual(updated.map(t=>t.id),items.map(t=>t.id))
          assert(updated.every(t=>t.status==='ACTIVE'&&t.revision===2))
          await assert.rejects(multi(batch),/已变化/)
          assert.equal(await tx.auditLog.count({where:{action:'ADS_DAY_REVIEW',entityId:{in:items.map(t=>t.id)}}}),2)
          console.log('PASS personal batch review rejects duplicate and stale items')
          const snapshot=await read()
          assert.equal(snapshot.items[0].term,'test')
          assert.equal(snapshot.day,origin.day)
          assert.equal(snapshot.digest,id.slice(4))
          assert.ok(!JSON.stringify(snapshot).includes('fixture-origin'))
          assert.equal(await readDay(tx,'day-reviewer','a',version,id),null)
          await tx.adReport.update({where:{id},data:{rawRows:[{...line,cost:5}]}})
          assert.equal(await read(),null)
          await tx.adReport.update({where:{id},data:{rawRows:[line],summary:{}}})
          assert.equal(await read(),null)
          assert.equal(await versions(first.versions.some(v=>v.digest===id.slice(4))?1:2),null)
          console.log('PASS day version pagination, adjacent date, tampering and permission checks')
          throw Error('rollback verified revision')
        }),/rollback verified revision/)
      }
      console.log('PASS daily history membership, account version and global role isolation')
      const changeSite=data=>db.platformSyncConfig.update({where:{id:config.id},data})
      await changeSite({enabled:false})
      assert.equal(await freshness(),null)
      await changeSite({enabled:true,credentials:wrapped})
      assert.equal(await freshness(),null)
      await changeSite({credentials:secrets.encryptCredentials({...decodedOwner,sellerId:'OTHER'})})
      assert.equal(await freshness(),null)
      await changeSite({credentials:upgraded})
      const row=await db.platformInventorySnapshot.create({data:{...key,sku:'verified-owner',syncedAt:new Date(100),
        fcDetail:{platformAccountId:owner.id,ownerKey:ownerFingerprint(owner.id,'OWNER')}}})
      assert.deepEqual(await freshness(),{orderWindow,previousOrderWindow,orderUpdatedAt:null,stockSyncedAt:row.syncedAt})
      const stockVersion=(await db.adAccount.findUniqueOrThrow({where:{id:'a'}})).updatedAt.toISOString()
      const productRead=(version=stockVersion)=>ownerFreshness(db,'unrelated','a',now,undefined,version,false,[
        {sku:row.sku,asin:'B000000001'},{sku:row.sku,asin:'B000000002'},{sku:'missing',asin:'B000000003'}])
      assert.equal(await productRead(new Date(0).toISOString()),null)
      const updateStock=data=>db.platformInventorySnapshot.update({where:{id:row.id},data})
      await updateStock({asin:'B000000001',availableQty:0,syncedAt:now})
      assert.deepEqual((await productRead()).productStock,['可售 0 件 · 同步 '+now.toISOString(),'ASIN 未核实','无同店快照'])
      await updateStock({availableQty:31,syncedAt:new Date(+now-86400001)})
      assert.equal((await productRead()).productStock[0],'快照超过 24 小时')
      await updateStock({syncedAt:now,fcDetail:{ownerKey:'other',platformAccountId:owner.id}})
      assert.equal((await productRead()).productStock[0],'无同店快照')
      await updateStock({asin:row.asin,availableQty:row.availableQty,syncedAt:row.syncedAt,fcDetail:row.fcDetail})
      await db.rolePermission.deleteMany({where:{roleId:'editor',permissionId:'inventory:list'}})
      assert.equal(await productRead(),null)
      await db.rolePermission.create({data:{roleId:'editor',permissionId:'inventory:list'}})
      console.log('PASS promoted FBA matches zero, rejects stale, foreign, changed account and revoked access')
      const ids=[]
      for(const [n,date] of ['05T07:59:59','05T08:00:00','12T06:59:59','12T07:00:00','08T09:00:00'].entries()){
        const data=load('@/lib/sync/mapper').mapUnifiedOrderToPlatformOrder({...header,platformOrderId:'window-'+n},owner.id,key.marketplaceId)
        ids.push((await db.platformOrder.create({data:{...data,orderedAt:new Date('2026-03-'+date+'Z'),
          status:'SHIPPED',sellerId:n===4?'other':'OWNER'}})).id)
      }
      assert.deepEqual((await freshness()).orderWindow,{...orderWindow,shipped:2,sampled:2})
      assert.deepEqual((await freshness()).previousOrderWindow,{...previousOrderWindow,shipped:2,sampled:2})
      const sameDay=await ownerFreshness(db,'unrelated','a',now,{startDate:'2026-03-11',endDate:'2026-03-11'})
      assert.equal(sameDay.orderWindow.shipped,1)
      assert.equal(sameDay.previousOrderWindow,undefined)
      console.log('PASS single Pacific date excludes next midnight and other sellers')
      const extras=['PENDING_PAYMENT','PENDING_SHIPMENT','PARTIAL_SHIPPED','DELIVERED','CANCELLED','EXCEPTION','UNKNOWN','OTHER','DELIVERED']
      const extraIds=[]
      for(const [i,status] of extras.entries()){
        const data=load('@/lib/sync/mapper').mapUnifiedOrderToPlatformOrder({...header,platformOrderId:'status-'+i},owner.id,key.marketplaceId)
        extraIds.push((await db.platformOrder.create({data:{...data,status,orderedAt:new Date('2026-03-11T16:00:00Z'),sellerId:i===8?'other':'OWNER'}})).id)
      }
      const statusWindow=await freshness()
      assert.deepEqual(statusWindow.orderWindow,{...orderWindow,shipped:2,sampled:2,otherStatuses:{
        payment:1,shipment:1,partial:1,delivered:1,cancelled:1,exception:1,other:2}})
      assert.equal(statusWindow.previousOrderWindow.otherStatuses,undefined)
      await db.platformOrder.deleteMany({where:{id:{in:extraIds}}})
      console.log('PASS local order status breakdown excludes foreign sellers and keeps shipped sample unchanged')
      const addBatch=status=>db.profitCalculation.create({data:{calculationNo:'sample-'+status,name:'fixture',periodType:'MONTH',
        period:'2026-03',startDate:new Date('2026-03-01'),endDate:new Date('2026-04-01'),status,totalRevenue:0,totalCost:0,
        totalExpense:0,totalProfit:0,netProfit:0,calculatedBy:'fixture'}})
      const initial=await addBatch('COMPLETED'),draft=await addBatch('DRAFT')
      const split={sku:'sample-sku',calculationId:initial.id,platformOrderId:ids[1],platformAccountId:owner.id,platformType:'AMAZON',
        productCost:2,salesAmount:0,totalIncome:0,totalCost:0,grossProfit:0,netProfit:0,
        totalIncomeCny:0,totalCostCny:0,netProfitCny:0,tags:[]}
      await db.profitDetail.createMany({data:[split,split,{...split,calculationId:draft.id},
        {...split,platformOrderId:ids[2],platformAccountId:null}]})
      assert.equal((await freshness()).orderWindow.batches,undefined)
      assert.equal((await freshness()).orderWindow.quantityIssues,undefined)
      assert.equal((await freshness()).orderWindow.batchGaps,undefined)
      const financeCode='finance:report'
      await db.permission.create({data:{id:financeCode,code:financeCode,module:'fixture',name:financeCode,displayName:financeCode}})
      assert.deepEqual(await inspectRights(),{scoped:true,orders:true,stock:true,finance:false,compareStock:false})
      await db.rolePermission.create({data:{roleId:'editor',permissionId:financeCode}})
      assert.deepEqual(await inspectRights(),{scoped:true,orders:true,stock:true,finance:true,compareStock:true})
      console.log('PASS scope rights diagnosis')
      assert.deepEqual((await freshness()).orderWindow.batches,{single:1,missing:1,multiple:0,quantityMatched:0})
      const gaps=async()=> (await freshness()).orderWindow.batchGaps
      assert.deepEqual(await gaps(),{scope:1,incomplete:0,absent:0})
      const pendingLine=await db.profitDetail.create({data:{...split,platformOrderId:ids[2],calculationId:draft.id}})
      assert.deepEqual(await gaps(),{scope:1,incomplete:0,absent:0})
      await db.profitDetail.deleteMany({where:{platformOrderId:ids[2],platformAccountId:null}})
      assert.deepEqual(await gaps(),{scope:0,incomplete:1,absent:0})
      await db.profitDetail.delete({where:{id:pendingLine.id}})
      assert.deepEqual(await gaps(),{scope:0,incomplete:0,absent:1})
      await db.profitDetail.create({data:{...split,platformOrderId:ids[2],platformAccountId:null}})
      console.log('PASS missing batch reasons are scoped, exclusive and finance-only')
      await db.platformOrder.update({where:{id:ids[1]},data:{items:[{sku:'sample-sku',quantity:2}]}})
      assert.equal((await freshness()).orderWindow.batches.quantityMatched,1)
      const item={sku:'sample-sku',quantity:2,platformProductId:'B000000001'}
      await db.platformOrder.update({where:{id:ids[1]},data:{items:[item]}})
      const snapshot=await db.platformInventorySnapshot.create({data:{...key,sku:item.sku,asin:item.platformProductId,
        fcDetail:{platformAccountId:owner.id,ownerKey:'wrong'}}})
      const checkAsin=async()=> (await freshness()).orderWindow.asinReview
      assert.deepEqual(await checkAsin(),{matched:0,different:0,unknown:2})
      const unavailable=await freshness()
      const priorGaps=unavailable.orderWindow.asinGaps
      const reasons=unavailable.orderWindow.identityReasons
      assert.ok(reasons.missing>=1)
      assert.equal(Object.values(reasons).reduce((a,b)=>a+b,0),unavailable.orderWindow.stockIssues.identity)
      assert.ok(priorGaps.noStock>=1)
      assert.equal(priorGaps.order+priorGaps.noStock+priorGaps.invalidStock,2)
      await db.platformInventorySnapshot.update({where:{id:snapshot.id},data:{fcDetail:row.fcDetail,asin:null}})
      assert.equal((await freshness()).orderWindow.identityReasons.incomplete,reasons.incomplete+1)
      assert.deepEqual((await freshness()).orderWindow.asinGaps,{...priorGaps,noStock:priorGaps.noStock-1,invalidStock:priorGaps.invalidStock+1})
      await db.platformInventorySnapshot.update({where:{id:snapshot.id},data:{asin:item.platformProductId}})
      assert.deepEqual(await checkAsin(),{matched:1,different:0,unknown:1})
      assert.equal((await freshness()).orderWindow.snapshotTiming.missing,1)
      await db.platformInventorySnapshot.update({where:{id:snapshot.id},data:{platformUpdatedAt:new Date('2026-03-11T18:00:00Z')}})
      for(const [age,field] of [[-1,'invalid'],[86400001,'expired'],[86400000,'zero']]){
        await db.platformInventorySnapshot.update({where:{id:snapshot.id},data:{syncedAt:new Date(now.getTime()-age),availableQty:0}})
        const {stockIssues,availability}= (await freshness()).orderWindow
        assert.equal(availability.zero,field==='zero'?1:0)
        if(field!=='zero')assert.equal(stockIssues[field],1)
        assert.equal(stockIssues.identity+stockIssues.expired+stockIssues.invalid,availability.unverified)
      }
      await db.platformInventorySnapshot.update({where:{id:snapshot.id},data:{syncedAt:now,availableQty:0}})
      assert.equal((await freshness()).orderWindow.availability.zero,1)
      await db.platformInventorySnapshot.update({where:{id:snapshot.id},data:{availableQty:4}})
      const dated=await freshness()
      assert.equal(dated.orderWindow.availability.positive,1)
      assert.equal(dated.orderWindow.snapshotTiming.during,1)
      assert.equal(dated.previousOrderWindow.snapshotTiming.after,1)
      assert.equal(unavailable.orderWindow.snapshotTiming.during,0)
      await db.platformInventorySnapshot.update({where:{id:snapshot.id},data:{asin:'B000000002'}})
      assert.equal((await freshness()).orderWindow.identityReasons.conflict,1)
      assert.deepEqual(await checkAsin(),{matched:0,different:1,unknown:1})
      await db.rolePermission.deleteMany({where:{roleId:'editor',permissionId:'inventory:list'}})
      assert.equal(await checkAsin(),undefined)
      assert.equal((await freshness()).orderWindow.identityReasons,undefined)
      assert.equal((await freshness()).orderWindow.stockIssues,undefined)
      assert.equal((await freshness()).orderWindow.availability,undefined)
      assert.equal((await freshness()).orderWindow.asinGaps,undefined)
      assert.equal((await freshness()).orderWindow.snapshotTiming,undefined)
      await db.rolePermission.create({data:{roleId:'editor',permissionId:'inventory:list'}})
      await db.platformInventorySnapshot.delete({where:{id:snapshot.id}})
      console.log('PASS ASIN comparison scoped to verified shop and inventory permission')
      const checkAllocation=async field=>{
        const result=(await freshness()).orderWindow
        assert.equal(result.allocatedUsd,field==='positive'?'0.20':field==='zero'?'0.00':undefined)
        assert.deepEqual(result.allocation,{missing:0,zero:0,positive:0,review:0,[field]:1})
        assert.ok(!JSON.stringify(result).includes('sample-sku'))
      }
      const product=await db.product.create({data:{sku:'sample-sku',name:'fixture',salePrice:1,images:[]}})
      const orderLines={platformOrderId:ids[1],calculationId:initial.id}
      const firstLine=await db.profitDetail.findFirstOrThrow({where:orderLines})
      await db.profitDetail.updateMany({where:orderLines,data:{adFee:1}})
      await checkAllocation('review')
      const operationNotes=async()=>{
        const window=(await freshness()).orderWindow
        return load('@/lib/ads/report-timing').operatingChecks(window,window).join('；')
      }
      assert.match(await operationNotes(),/未关联或停用 1 单/)
      assert.equal((await freshness()).orderWindow.allocationIssues.productUnknown,1)
      await db.profitDetail.updateMany({where:orderLines,data:{productId:product.id}})
      await db.product.update({where:{id:product.id},data:{sku:'other-sku'}})
      await checkAllocation('review')
      assert.match(await operationNotes(),/商品 SKU 不符 1 单/)
      assert.equal((await freshness()).orderWindow.allocationIssues.productMismatch,1)
      await db.product.update({where:{id:product.id},data:{sku:'sample-sku',deletedAt:new Date()}})
      await checkAllocation('review')
      await db.product.update({where:{id:product.id},data:{deletedAt:null}})
      await db.profitDetail.update({where:{id:firstLine.id},data:{productId:null}})
      await checkAllocation('review')
      await db.profitDetail.updateMany({where:orderLines,data:{productId:product.id,adFee:null}})
      console.log('PASS missing, changed, retired and partially mapped products exclude entire order allocation')
      await checkAllocation('missing')
      for(const [adFee,expected] of [[0,'zero'],[.1,'positive'],[-.1,'review']]){
        await db.profitDetail.updateMany({where:{platformOrderId:ids[1],calculationId:initial.id},data:{adFee}})
        await checkAllocation(expected)
        if(expected==='positive'){
          const stockFees=async()=> (await freshness()).orderWindow.stockAllocation
          assert.deepEqual(await stockFees(),{orders:0,usd:null})
          const linked=await db.platformInventorySnapshot.create({data:{...key,sku:item.sku,asin:item.platformProductId,
            fcDetail:row.fcDetail,syncedAt:now,availableQty:0}})
          assert.deepEqual(await stockFees(),{orders:1,usd:'0.20',zeroStockOrders:1,zeroStockUsd:'0.20'})
          await db.platformInventorySnapshot.update({where:{id:linked.id},data:{availableQty:1}})
          assert.deepEqual(await stockFees(),{orders:1,usd:'0.20',zeroStockOrders:0,zeroStockUsd:null})
          await db.rolePermission.deleteMany({where:{roleId:'editor',permissionId:'inventory:list'}})
          assert.equal(await stockFees(),undefined)
          await db.rolePermission.create({data:{roleId:'editor',permissionId:'inventory:list'}})
          await db.platformInventorySnapshot.update({where:{id:linked.id},data:{syncedAt:new Date(now.getTime()-86400001)}})
          assert.deepEqual(await stockFees(),{orders:0,usd:null})
          await db.platformInventorySnapshot.delete({where:{id:linked.id}})
        }
      }
      assert.match(await operationNotes(),/负数待核对 1 单/)
      assert.deepEqual((await freshness()).orderWindow.allocationIssues,{productMismatch:0,productUnknown:0,currency:0,invalid:0,negative:1})
      await db.profitDetail.updateMany({where:{platformOrderId:ids[1],calculationId:initial.id},data:{currency:'CAD'}})
      assert.deepEqual((await freshness()).orderWindow.allocationIssues,{productMismatch:0,productUnknown:0,currency:1,invalid:0,negative:0})
      await checkAllocation('review')
      await db.profitDetail.updateMany({where:{platformOrderId:ids[1],calculationId:initial.id},data:{currency:'USD'}})
      const foreign=await db.profitDetail.create({data:{...split,platformAccountId:null}})
      assert.equal((await freshness()).orderWindow.allocation,undefined)
      assert.equal((await freshness()).orderWindow.quantityIssues.scope,1)
      await db.profitDetail.delete({where:{id:foreign.id}})
      const extra=await db.profitDetail.create({data:{...split,sku:'extra-sku'}})
      assert.equal((await freshness()).orderWindow.quantityIssues.unexpected,1)
      assert.equal((await freshness()).orderWindow.allocation,undefined)
      await db.profitDetail.delete({where:{id:extra.id}})
      for(const [quantity,issue] of [[3,'different'],[0,'unknown']]){
        await db.platformOrder.update({where:{id:ids[1]},data:{items:[{sku:'sample-sku',quantity}]}})
        assert.deepEqual((await freshness()).orderWindow.quantityIssues,{scope:0,unexpected:0,unknown:0,missing:0,different:0,[issue]:1})
      }
      await db.platformOrder.update({where:{id:ids[1]},data:{items:[{sku:'sample-sku',quantity:2},{sku:'absent',quantity:1}]}})
      assert.equal((await freshness()).orderWindow.batches.quantityMatched,0)
      assert.equal((await freshness()).orderWindow.quantityIssues.missing,1)
      await db.platformOrder.update({where:{id:ids[1]},data:{items:[{sku:'sample-sku',quantity:3},{sku:'absent',quantity:1}]}})
      assert.deepEqual((await freshness()).orderWindow.quantityIssues,{scope:0,unexpected:0,unknown:0,missing:1,different:0})
      await db.profitCalculation.update({where:{id:draft.id},data:{status:'COMPLETED'}})
      const scopedFinance=await ownerFreshness(db,'unrelated','a',now,orderWindow)
      assert.equal(scopedFinance.orderWindow.quantityIssues,undefined)
      assert.equal(scopedFinance.orderWindow.allocation,undefined)
      assert.equal(scopedFinance.orderWindow.allocatedUsd,undefined)
      assert.deepEqual(scopedFinance.orderWindow.batches,{single:0,missing:1,multiple:1,quantityMatched:0})
      assert.ok(!JSON.stringify(scopedFinance).includes(initial.id))
      await db.rolePermission.deleteMany({where:{roleId:'editor',permissionId:financeCode}})
      assert.equal((await freshness()).orderWindow.batches,undefined)
      await db.profitCalculation.deleteMany({where:{id:{in:[initial.id,draft.id]}}})
      await db.product.delete({where:{id:product.id}})
      console.log('PASS scoped finance summary, draft, split, missing ownership, multiple batches and withdrawal')
      const overflow=Array.from({length:100},(_,i)=>({
        ...load('@/lib/sync/mapper').mapUnifiedOrderToPlatformOrder({...header,platformOrderId:'overflow-'+i},owner.id,key.marketplaceId),
        orderedAt:new Date('2026-03-11T18:00:00Z'),status:'SHIPPED',sellerId:'OWNER'}))
      await db.platformOrder.createMany({data:overflow})
      const historical=await ownerFreshness(db,'unrelated','a',now,{startDate:'2026-03-12',endDate:'2026-03-12'})
      assert.deepEqual(historical,{orderWindow:{startDate:'2026-03-12',endDate:'2026-03-12',shipped:1,sampled:1}})
      const changedConfigDb=new Proxy(db,{get(target,key){
        if(key!=='$transaction')return target[key]
        return async(...args)=>{
          const data=await db.$transaction(...args)
          await changeSite({credentials:secrets.encryptCredentials(decodedOwner)})
          return data
        }
      }})
      assert.equal(await ownerFreshness(changedConfigDb,'unrelated','a',now,orderWindow),null)
      assert.deepEqual(await ownerFreshness(db,'unrelated','a',now,orderWindow),{orderWindow:{...orderWindow,shipped:102,sampled:99}})
      let revokedDuringRead=false
      const revokedDb=new Proxy(db,{get(target,key){
        if(key!=='$transaction')return target[key]
        return async(...args)=>{
          const data=await db.$transaction(...args)
          await db.rolePermission.deleteMany({where:{roleId:'editor',permissionId:'order:list'}})
          revokedDuringRead=true
          return data
        }
      }})
      assert.equal(await ownerFreshness(revokedDb,'unrelated','a',now,orderWindow),null)
      assert.equal(revokedDuringRead,true)
      await db.rolePermission.create({data:{roleId:'editor',permissionId:'order:list'}})
      console.log('PASS historical order coverage denied without order permission and after concurrent revocation')
      const limited=await freshness()
      // 结束边界上的次日订单占用最近 100 单中的一席。
      assert.deepEqual(limited.orderWindow,{...orderWindow,shipped:102,sampled:99})
      assert.deepEqual(limited.previousOrderWindow,{...previousOrderWindow,shipped:2,sampled:0})
      assert.deepEqual(await inspectRights(),{scoped:true,orders:true,stock:true,finance:false,compareStock:false})
      await db.rolePermission.create({data:{roleId:'editor',permissionId:financeCode}})
      assert.deepEqual(await inspectRights(),{scoped:true,orders:true,stock:true,finance:true,compareStock:true})
      console.log('PASS scope rights diagnosis')
      const periodCoverage=await freshness()
      assert.equal(periodCoverage.orderWindow.periodSampled,100)
      const daily=periodCoverage.orderWindow.daily
      assert.equal(daily.length,7)
      assert.deepEqual(daily[0],{day:'2026-03-05',local:1,reviewed:0})
      assert.deepEqual(daily[3],{day:'2026-03-08',local:0,reviewed:0})
      assert.deepEqual(daily[6],{day:'2026-03-11',local:101,reviewed:100})
      assert.equal(daily.reduce((n,d)=>n+d.local,0),102)
      assert.equal(limited.orderWindow.daily,undefined)
      console.log('PASS local order days include unsampled orders and isolate other sellers across DST')
      assert.equal(periodCoverage.orderWindow.batches.missing,100)
      assert.equal(periodCoverage.previousOrderWindow.sampled,0)
      assert.equal(periodCoverage.previousOrderWindow.periodSampled,2)
      assert.equal(periodCoverage.previousOrderWindow.batches.missing,2)
      assert.equal((await ownerFreshness(db,'unrelated','a',now,previousOrderWindow)).orderWindow.periodSampled,2)
      await db.rolePermission.deleteMany({where:{roleId:'editor',permissionId:financeCode}})
      console.log('PASS finance sampling within each window even when recent shop coverage is zero')
      await db.platformOrder.deleteMany({where:{platformOrderId:{startsWith:'overflow-'}}})
      await db.platformOrder.deleteMany({where:{id:{in:ids}}})
      console.log('PASS US order Pacific window inclusive start exclusive end and unrelated seller')
      for(const [model,count] of [['platformInventorySnapshot',1],['auditLog',2]]){
        let reads=0
        const intercepted=new Proxy(db,{get(target,key){
          if(key!==model)return target[key]
          return {findFirst:async args=>{
            const result=await db[model].findFirst(args)
            if(++reads===count)await db.rolePermission.deleteMany({where:{roleId:'editor',permissionId:'inventory:list'}})
            return result
          }}
        }})
        assert.equal(await ownerFreshness(intercepted,'unrelated','a'),null)
        assert.equal(reads,count)
        assert.deepEqual(await freshness(),{orderWindow,previousOrderWindow,orderUpdatedAt:null})
        await db.rolePermission.create({data:{roleId:'editor',permissionId:'inventory:list'}})
      }
      console.log('PASS US order revoke during snapshot and final ownership proof')
      await db.adAccount.update({where:{id:'a'},data:{name:'reverification test'}})
      assert.equal(await freshness(),null)
      assert.deepEqual(await bind(),{changed:false,reverified:true})
      assert.deepEqual(await bind(),{changed:false})
      const scoped=load('@/app/api/v1/ads/inventory/route')
      const request=async id=>scoped.GET(new NextRequest('http://localhost/api/v1/ads/inventory?accountId='+id))
      assert.equal((await request('other')).status,404)
      const boundVersion=(await db.adAccount.findUniqueOrThrow({where:{id:'a'}})).updatedAt.toISOString()
      assert.equal((await request('a&accountVersion='+boundVersion)).status,200)
      assert.equal((await request('a&accountVersion='+new Date(0).toISOString())).status,404)
      assert.equal((await request('a&accountId=other')).status,400)
      assert.equal((await request('a&accountVersion='+boundVersion+'&accountVersion='+boundVersion)).status,400)
      for(const query of ['window=recent&window=recent','window=custom','window='])
        assert.equal((await request('a&'+query)).status,400)
      const liveCoverage=await (await request('a&window=recent&accountVersion='+boundVersion)).json()
      const recentNow=new Date()
      for(const previous of [false,true]){
        const range=load('@/lib/ads/live-report').reportWindow(recentNow,previous,true)
        assert.deepEqual(liveCoverage[previous?'previousOrderWindow':'orderWindow'],{...range,shipped:0,sampled:0})
      }
      assert.equal((await request('a&window=recent&accountVersion='+new Date(0).toISOString())).status,404)
      console.log('PASS recent order window and stale, invalid, duplicate scope checks')
      assert.deepEqual(await (await request('a')).json(),{orderWindow:{...load('@/lib/ads/live-report').reportWindow(),shipped:0,sampled:0},previousOrderWindow:{...load('@/lib/ads/live-report').reportWindow(new Date(),true),shipped:0,sampled:0},orderUpdatedAt:null,stockSyncedAt:row.syncedAt.toISOString()})
      await db.rolePermission.deleteMany({where:{permissionId:'ads:account:a'}})
      assert.equal(await freshness(),null)
      await db.platformInventorySnapshot.delete({where:{id:row.id}})
      console.log('PASS US order scoped timestamps require both explicit account and resource permissions')
    }
    const item={sku:'fixture',platformProductId:'fixture',quantity:1,amount:1,unitPrice:1,currency:'USD',productName:'fixture'}
    const legacy=[]
    for(let n=0;n<3;n++){
      const platformOrderId='legacy-'+n
      const data=load('@/lib/sync/mapper').mapUnifiedOrderToPlatformOrder({...header,platformOrderId},owner.id,key.marketplaceId)
      legacy.push((await db.platformOrder.create({data})).id)
    }
    let interrupt=true,reads=0
    injected['@/lib/sync/adapters/amazon'].amazonAdapter.fetchOrderDetail=async(platformOrderId,config,strict)=>{
      assert.equal(strict,true)
      reads++
      if(interrupt&&reads===2)throw Error('interrupted')
      return {...header,platformOrderId,totalAmount:platformOrderId==='legacy-2'?2:1,items:[item]}
    }
    const restore=()=>load('@/lib/sync/us-owner').restoreUsOrderItems('fixture',legacy)
    const gapBefore=(await (await inventory()).json()).gaps.orders
    assert.ok(gapBefore>=legacy.length)
    const checkRestored=async expected=>{
      assert.equal((await (await inventory()).json()).gaps.orders,gapBefore-expected)
      const {sample,coverage}=await load('@/lib/ads/profit-coverage').profitCoverage(db,key.marketplaceId,'OWNER',[])
      assert.equal(sample.length,expected)
      assert.equal(coverage.orders.total,expected)
      assert.equal(coverage.orders.noCompletedDetail,expected)
      assert.equal(coverage.detailReview.completed,0)
      assert.ok(sample.every(r=>r.items.length===1&&r.items[0].sku===item.sku&&r.items[0].quantity===1))
    }
    await checkRestored(0)
    await assert.rejects(restore(),/interrupted/)
    await checkRestored(1)
    interrupt=false
    assert.deepEqual(await restore(),{filled:1,skipped:1,unmatched:1})
    await checkRestored(2)
    assert.deepEqual(await restore(),{filled:0,skipped:2,unmatched:1})
    await checkRestored(2)
    assert.equal(reads,5)
    assert.equal(await db.auditLog.count({where:{action:'VERIFY_ORDER_OWNER'}}),2)
    assert.equal((await db.platformOrder.findUniqueOrThrow({where:{id:legacy[2]}})).sellerId,null)
    const {financeCoverage}=load('@/lib/ads/finance-coverage')
    const orderId='000-1111111-2222222'
    const feeData=load('@/lib/sync/mapper').mapUnifiedOrderToPlatformOrder({...header,platformOrderId:orderId,items:[item]},owner.id,key.marketplaceId)
    const local=await db.platformOrder.create({data:{...feeData,sellerId:'OWNER',commissionFee:'1.23'}})
    const shipment={orderId,postedAt:+header.createdAt+1000,seller:'OWNER',type:'Shipment',status:'RELEASED',fees:{commission:true},balanced:true,
      commissionLines:[{sku:item.sku,asin:item.platformProductId,quantity:1,cents:123}]}
    const compare=async(...rows)=>(await financeCoverage(db,rows,'OWNER',new Date(0))).commission
    assert.equal((await compare(shipment)).matched,1)
    assert.equal((await compare({...shipment,postedAt:+header.createdAt-1})).excluded,1)
    const prior=await financeCoverage(db,[shipment],'OWNER',new Date(+header.createdAt+1))
    assert.equal(prior.timing.prior,1)
    assert.equal(prior.commission.matched,1)
    await assert.rejects(financeCoverage(db,[shipment],'OWNER',new Date(shipment.postedAt+1)),/窗口/)
    assert.equal((await compare(shipment,{...shipment,type:'Refund'})).excluded,1)
    assert.equal((await compare({...shipment,status:'DEFERRED'})).excluded,1)
    assert.equal((await compare({...shipment,commissionLines:[{...shipment.commissionLines[0],quantity:2}]})).excluded,1)
    await db.platformOrder.update({where:{id:local.id},data:{commissionFee:0}})
    assert.equal((await compare(shipment)).different,1)
    await db.platformOrder.update({where:{id:local.id},data:{commissionFee:null}})
    assert.equal((await compare(shipment)).missing,1)
    console.log('PASS order commission, mismatched quantities, refund, deferred and missing fees')
    console.log('PASS historical order interruption, resume, amount mismatch and replay')
    console.log('PASS dual seller verification, version change, audit rollback and replay')
    delete process.env.ENCRYPTION_KEY
    injected['@/lib/crypto-utils']={decryptCredentials:()=>({sellerId:'OWNER'})}
    await db.syncJob.update({where:{id:stale.id},data:{isRunning:true}})
    const jobs=load('@/lib/sync/sync-jobs')
    await Promise.all([jobs.runDueSyncJobs(1,true),jobs.runDueSyncJobs(1,true)])
    const where={...key,resource:'orders'}
    assert.equal(await db.syncJob.count({where}),1)
    for(let i=0;i<2;i++){
      await db.syncJob.updateMany({where,data:{nextRunAt:new Date(0)}})
      const runs=await Promise.all([jobs.runDueSyncJobs(1,true),jobs.runDueSyncJobs(1,true)])
      const results=runs.flatMap(r=>r.outcomes)
      assert.equal(results.length,1)
      assert.equal(results[0].status,'success')
      assert.equal(calls,(i+1)*2)
      const orders=await db.platformOrder.findMany({where:{...key,platformOrderId:header.platformOrderId}})
      assert.equal(orders.length,1)
      assert.equal(orders[0].sellerId,"OWNER")
      if(i===0)await db.platformOrder.update({where:{id:orders[0].id},data:{items:[{sku:'preserved'}]}})
      else assert.equal(orders[0].items[0].sku,'preserved')
    }
    assert.equal(await db.auditLog.count({where:{entityId:header.platformOrderId,action:"SYNC_NOTIFICATION"}}),1)
    assert.equal((await db.syncJob.findUniqueOrThrow({where:{id:stale.id}})).isRunning,true)
    assert.ok((await db.platformSyncConfig.findUniqueOrThrow({where:{id:config.id}})).lastSyncAt)
    const progress=async()=>(await db.platformSyncConfig.findUniqueOrThrow({where:{id:config.id}})).lastSyncAt
    const before=await progress()
    await db.syncJob.updateMany({where,data:{nextRunAt:new Date(0)}})
    assert.equal((await jobs.runDueSyncJobs(1,true)).outcomes[0].status,'failed')
    assert.deepEqual(await progress(),before)
    assert.equal((await db.platformOrder.findFirstOrThrow({where:{platformOrderId:header.platformOrderId}})).syncVersion,2)
    for(const expectedCalls of [7,8]){
      await db.syncJob.updateMany({where,data:{nextRunAt:new Date(0)}})
      assert.equal((await jobs.runDueSyncJobs(1,true)).outcomes[0].status,'failed')
      assert.equal(calls,expectedCalls)
      assert.match((await db.syncJob.findFirstOrThrow({where})).lastError,/配置或店铺已变化/)
      assert.deepEqual(await progress(),before)
      assert.equal((await db.platformOrder.findFirstOrThrow({where:{platformOrderId:header.platformOrderId}})).syncVersion,2)
    }
    console.log('PASS atomic shop and config changes halt order pagination before next fetch')
    await db.platformAccount.update({where:{id:owner.id},data:{isActive:false}})
    await db.syncJob.updateMany({where,data:{nextRunAt:new Date(0)}})
    assert.equal((await jobs.runDueSyncJobs(1,true)).outcomes[0].status,'failed')
    assert.equal(calls,8)
    assert.match((await db.syncJob.findFirstOrThrow({where})).lastError,/归属不一致/)
    await db.platformAccount.update({where:{id:owner.id},data:{isActive:true}})
    await db.platformSyncConfig.update({where:{id:config.id},data:{isSyncing:true}})
    await db.syncJob.updateMany({where,data:{nextRunAt:new Date(0)}})
    assert.equal((await jobs.runDueSyncJobs(1,true)).outcomes[0].status,'failed')
    assert.equal(calls,8)
    assert.match((await db.syncJob.findFirstOrThrow({where})).lastError,/正在使用/)
    assert.deepEqual(await progress(),before)
    assert.ok((await db.platformSyncConfig.findUniqueOrThrow({where:{id:config.id}})).isSyncing)
    await db.platformSyncConfig.update({where:{id:config.id},data:{isSyncing:false}})
    console.log('PASS atomic order guard preserves active inventory lock without API requests')
    // Hold a real uncommitted rebind. The worker sees the original owner until it locks the row.
    for(const progressOnly of [false,true]){
      emptyPage=progressOnly
      await db.syncJob.updateMany({where,data:{nextRunAt:new Date(0)}})
      let pending
      await db.$transaction(async tx=>{
        const [{pid}]=await tx.$queryRawUnsafe('SELECT pg_backend_pid() AS pid')
        await tx.platformAccount.update({where:{id:owner.id},data:{shopId:'NEWOWNER'}})
        pending=jobs.runDueSyncJobs(1,true)
        await waitForShare(pid)
      },{timeout:8000})
      assert.equal((await pending).outcomes[0].status,'failed')
      assert.deepEqual(await progress(),before)
      assert.equal((await db.platformOrder.findFirstOrThrow({where:{platformOrderId:header.platformOrderId}})).syncVersion,2)
      assert.equal((await db.syncJob.findFirstOrThrow({where})).isRunning,false)
      await db.platformAccount.update({where:{id:owner.id},data:{shopId:'OWNER'}})
    }
    console.log('PASS atomic concurrent rebind blocks stale order and empty-page progress writes')
    platformFailure=true
    await db.syncJob.updateMany({where,data:{nextRunAt:new Date(0)}})
    const failure=(await jobs.runDueSyncJobs(1,true)).outcomes[0]
    assert.equal(failure.status,'failed')
    assert.match(failure.errors[0],/平台授权不可用/)
    assert.ok(!JSON.stringify(failure).includes('private-fixture-marker'))
    assert.equal((await db.syncJob.findFirstOrThrow({where})).lastError,failure.errors[0])
    assert.equal(await db.platformSyncLog.count({where:{errorMessage:{contains:'private-fixture-marker'}}}),0)
    assert.deepEqual(await progress(),before)
    console.log('PASS US order diagnostics distinguish busy, changed, binding and authorization without raw text')
    console.log('PASS US order scheduler isolated claims, empty pages, replay and item preservation')
  }
  {
    const target='audit-target'
    const where={id:target}
    await db.user.create({data:{id:target,email:'audit-target@example.invalid',isApproved:true,isActive:true}})
    const auth=injected['@/lib/auth-unified']
    const savedAuth=auth.getUserFromRequest
    let actor='missing-operator'
    auth.getUserFromRequest=async()=>({id:actor,role:'admin'})
    const users=load('@/app/api/users/[id]/route')
    const roles=load('@/app/api/users/[id]/roles/route')
    const assign=roleIds=>roles.POST(new NextRequest('http://localhost/api/users/'+target+'/roles',{
      method:'POST',body:JSON.stringify({roleIds})}),{params:Promise.resolve(where)})
    const primary=()=>users.PUT(new NextRequest('http://localhost/api/users/'+target,{
      method:'PUT',body:JSON.stringify({role:'editor'})}),{params:Promise.resolve(where)})
    const perms=injected['@/lib/permissions']
    const invalidated=[]
    perms.invalidateUserPermissionsCache=id=>invalidated.push(id)
    const originalPerm=perms.hasPermission
    perms.hasPermission=async()=>false
    assert.equal((await primary()).status,403)
    assert.equal((await assign(['editor'])).status,403)
    perms.hasPermission=originalPerm
    assert.equal((await assign(['editor'])).status,500)
    assert.equal(await db.userRole.count({where:{userId:target}}),0)
    assert.deepEqual(invalidated,[])
    actor='fixture'
    assert.equal((await primary()).status,200)
    assert.deepEqual(invalidated,[target])
    const list=await roles.GET(new NextRequest('http://localhost/api/users/'+target+'/roles'),{params:Promise.resolve(where)})
    assert.equal((await list.json()).data[0].isPrimary,true)
    assert.equal((await assign(['editor'])).status,200)
    assert.equal((await assign(['invalid'])).status,400)
    assert.equal(await db.userRole.count({where:{userId:target}}),1)
    const live=load('@/lib/ads/bid-market')
    assert.equal(await live.currentAdsEditor(db,target),true)
    assert.equal((await assign([])).status,200)
    assert.equal(await live.currentAdsEditor(db,target),false)
    assert.equal(await live.currentAdsViewer(db,target),false)
    assert.equal(await live.currentAdsAdmin(db,target),false)
    console.log('PASS atomic role withdrawal removes live advertising access')
    const changes=await db.auditLog.findMany({where:{entityId:target,action:'USER_ROLES_CHANGED'}})
    assert.equal(changes.length,2)
    assert.ok(changes.every(e=>e.userId===actor&&e.entityType==='User'))
    assert.ok(changes.some(e=>e.details.before[0]?.roleId==='editor'&&!e.details.after.length))
    console.log('PASS atomic role assignment permission, rollback and event deduplication')
    actor='missing-operator'
    const change=(method,active)=>users[method](new NextRequest('http://localhost/api/users/'+target,{
      method,body:method==='PUT'?JSON.stringify({isActive:active}):undefined}),{params:Promise.resolve(where)})
    assert.equal((await change('PUT',false)).status,500)
    assert.equal((await db.user.findUniqueOrThrow({where})).isActive,true)
    assert.equal((await change('DELETE')).status,500)
    assert.ok(await db.user.findUnique({where}))
    actor='fixture'
    assert.equal((await change('PUT',false)).status,200)
    assert.equal((await change('PUT',true)).status,200)
    assert.equal((await change('DELETE')).status,200)
    const events=await db.auditLog.findMany({where:{entityType:'User',entityId:target,userId:actor}})
    assert.deepEqual(events.map(e=>e.action).sort(),['USER_DELETED','USER_DISABLED','USER_ENABLED','USER_ROLES_CHANGED','USER_ROLES_CHANGED'])
    auth.getUserFromRequest=savedAuth
    console.log('PASS atomic user status and deletion audit')
  }
  console.log('PASS simulated account withdrawal and audit rollback')
  console.log('PASS account create rollback, retry and duplicate')
  console.log('PASS account audit failure rollback and scoped retry')
  console.log('PASS offline Chromium cross-page XLSX selected IDs only, export denied after revocation')
  console.log('PASS 51 rows, page boundary, revoked editor and retry')
  console.log('PASS keyword PUT rollback after audit FK error and atomic retry')
}
run().catch(error=>{console.error('Fixture failed',error.code,error.actual,error.expected);process.exitCode=1}).finally(()=>db.$disconnect())

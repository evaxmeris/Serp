// 只读抽查一笔缺失明细的美站已发货订单。仅输出数量，不输出订单、用户、商品或凭证。
const ts=require('typescript'),fs=require('node:fs')
function load(path){
  const out={}
  const js=ts.transpileModule(fs.readFileSync('src/lib/'+path+'.ts','utf8'),{compilerOptions:{module:1,target:9,esModuleInterop:true}}).outputText
  new Function('exports','require',js)(out,n=>n==='./bid-market'?load('ads/bid-market'):n==='./base'?load('sync/adapters/base'):n==='./inventory-diff'?load('ads/inventory-diff'):require(n))
  return out
}
const db=new(require('@prisma/client').PrismaClient)()
async function check(){
 const key={platformCode:'amazon',marketplaceId:'ATVPDKIKX0DER'}
 const site=await db.platformSyncConfig.findUnique({where:{platformCode_marketplaceId:key},select:{credentials:true,enabled:true,id:true,updatedAt:true,lastSyncAt:true}})
 if(process.argv.includes('--sync-health')){
   const logs=await db.platformSyncLog.findMany({where:{...key,resource:'orders'},select:{triggerType:true,startedAt:true,status:true},orderBy:{startedAt:'desc'},take:100})
   const age=date=>date?Math.floor((Date.now()-date.getTime())/60000):null
   const jobs=await db.syncJob.findMany({where:{...key,resource:{in:['orders','all']}},select:{enabled:true,isRunning:true,lastRunAt:true,nextRunAt:true}})
   console.log({jobs:jobs.length,active:jobs.filter(j=>j.enabled).length,running:jobs.filter(j=>j.isRunning).length,
     due:jobs.filter(j=>j.enabled&&(!j.nextRunAt||j.nextRunAt<=new Date())).length,
     everRun:jobs.some(j=>j.lastRunAt),enabled:!!site?.enabled,progressMinutes:age(site?.lastSyncAt),sample:logs.length,
     scheduled:logs.filter(l=>l.triggerType==='scheduled').length,latestMinutes:age(logs[0]?.startedAt),
     latestSucceeded:logs[0]?.status==='success',processing:logs.filter(l=>l.status==='processing').length})
   return
 }
 if(!site?.enabled)throw Error()
 const credentials=load('crypto-utils').decryptCredentials(site.credentials)
 if((credentials.region||'na').toLowerCase()!=='na')throw Error()
 if(process.argv.includes('--order-preview')){
   const adapter=load('sync/adapters/amazon').amazonAdapter
   adapter.log=()=>{}
   const config={...key,credentials}
   const end=Date.now()-180000
   const params={page:1,pageSize:100,createdAtStart:new Date(end-60*86400000),createdAtEnd:new Date(end)}
   const created=new Map()
   const ids=new Set()
   let duplicates=0
   do{
     if(params.page>40)throw Error()
     for(const row of await adapter.fetchOrders(params,config)){
       if(ids.has(row.platformOrderId))duplicates++
       created.set(row.platformOrderId,row.createdAt)
       ids.add(row.platformOrderId)
     }
     params.page++
   }while(params.hasMore)
   const local=await db.platformOrder.findMany({where:{platformCode:key.platformCode,platformOrderId:{in:[...ids]}},select:{marketplaceId:true}})
   const ledger=await adapter.fetchUsFinanceAudit(config,new Date(end-10*86400000),new Date(end-3*86400000))
   const {orderTiming}=load('ads/finance-coverage')
   const timing={prior:0,within:0,invalid:0,unknown:0}
   const refs=new Set(ledger.map(t=>t.orderId).filter(Boolean))
   for(const id of refs)if(created.has(id))
     timing[orderTiming(ledger.filter(r=>r.orderId===id),created.get(id),new Date(end-10*86400000))]++
   const ages=[...refs].filter(id=>created.has(id)).map(id=>Math.ceil((end-created.get(id))/86400000))
   const unmatched=[...refs].filter(id=>!ids.has(id))
   let olderConfirmed=0,unverified=0,nonstandard=0,inWindowGap=0
   for(const id of unmatched.slice(0,5)){
     if(!/^\d{3}-\d{7}-\d{7}$/.test(id)){nonstandard++; continue}
     try{
       const detail=await adapter.fetchOrderDetail(id,config)
       if(detail.createdAt<params.createdAtStart)olderConfirmed++
       else inWindowGap++
     }catch{unverified++}
   }
   console.log({timing,oldestMatchedDays:ages.length?Math.max(...ages):null,olderThan30:ages.filter(days=>days>30).length,nonstandard,inWindowGap,olderConfirmed,unverified:unverified+Math.max(0,unmatched.length-5),pages:params.page-1,orders:ids.size,duplicates,missing:ids.size-local.length,
     siteConflicts:local.filter(r=>r.marketplaceId!==key.marketplaceId).length,
     cursorAgeDays:site.lastSyncAt?Math.floor((Date.now()-site.lastSyncAt)/86400000):null,
     financeOrders:refs.size,remoteMatches:[...refs].filter(id=>ids.has(id)).length})
   return
 }
 if(process.argv.includes('--finance-check')){
   const adapter=load('sync/adapters/amazon').amazonAdapter
   adapter.log=()=>{}
   const end=Date.now()-3*86400000
   const rows=await adapter.fetchUsFinanceAudit({...key,credentials},new Date(end-7*86400000),new Date(end))
   const {financeCoverage}=load('ads/finance-coverage')
   const coverage=await financeCoverage(db,rows,credentials.sellerId,new Date(end-7*86400000))
   const latest=await db.platformOrder.aggregate({where:{...key,platformAccount:{isActive:true,isTest:false,platformType:'AMAZON'}},_max:{orderedAt:true}})
   const last=latest._max.orderedAt
   console.log({shipmentsWithCommissionLines:rows.filter(r=>r.type==='Shipment'&&r.commissionLines).length,latestOrderAgeDays:last?Math.floor((Date.now()-last.getTime())/86400000):null,...coverage})
   return
 }
 if(process.argv.includes('--inventory')){
   const adapter=load('sync/adapters/amazon').amazonAdapter
   adapter.log=()=>{}
   const inventory=await adapter.fetchInventorySnapshots({...key,credentials})
   const local=await db.platformInventorySnapshot.findMany({where:key,select:{id:true,updatedAt:true,fcDetail:true,sku:true,asin:true,fnsku:true,availableQty:true,reservedQty:true,inboundQty:true,syncedAt:true}})
   const accounts=await db.platformAccount.findMany({where:{platformType:'AMAZON',accountId:key.marketplaceId,isActive:true,isTest:false},
     select:{id:true,shopId:true,updatedAt:true},take:2})
   const diff=load('ads/inventory-review').inventoryReview({marketplaceId:key.marketplaceId,configId:site.id,version:site.updatedAt,
     sealed:typeof site.credentials==='string',sellerId:credentials.sellerId,configuredSite:credentials.marketplaceId,accounts},local,inventory)
   const {legacy,unmatched,conflicts,issues}=diff.review
   console.log({legacy,unmatched,conflicts,issues})
   console.log({quantityDiff:diff.changed,identifiersToCheck:diff.items.filter(i=>i.status==='标识待核对').length,
     platformOnly:diff.items.filter(i=>i.status==='仅平台').length,erpOnly:diff.items.filter(i=>i.status==='仅 ERP').length,
     stale:local.filter(i=>Date.now()-i.syncedAt.getTime()>86400000).length})
   console.log({liveRows:inventory.length,localRows:local.length,withAsin:inventory.filter(i=>i.asin).length,
     sellable:inventory.filter(i=>i.availableQty>0).length,sellerConfigured:!!credentials.sellerId})
   return
 }
 const rows=await db.platformOrder.findMany({where:{...key,status:'SHIPPED',platformAccount:{isActive:true,isTest:false,platformType:'AMAZON'}},
   select:{platformOrderId:true,items:true,totalAmount:true,orderedAt:true,currency:true},orderBy:{orderedAt:'desc'},take:100})
 const order=rows.find(r=>Array.isArray(r.items)&&!r.items.length)
 if(!order){console.log('no eligible sample');return}
 const adapter=load('sync/adapters/amazon').amazonAdapter
 adapter.log=()=>{}
 if(process.argv.includes('--history-preview')){
   let checked=0,matched=0,failed=0
   for(const row of rows.filter(r=>Array.isArray(r.items)&&!r.items.length).slice(0,5)){
     try{
       const detail=await adapter.fetchOrderDetail(row.platformOrderId,{...key,credentials},true)
       checked++
       if(row.currency===detail.currency&&row.totalAmount.equals(detail.totalAmount)&&+row.orderedAt===+detail.createdAt)matched++
     }catch{failed++}
   }
   console.log({checked,matched,failed})
   return
 }
 const result=await adapter.fetchOrderDetail(order.platformOrderId,{...key,credentials})
 console.log({checked:1,items:result.items.length,withSku:result.items.filter(i=>typeof i.sku==='string'&&i.sku.trim()).length})
}
check().catch(e=>{console.error('read failed',e.message?.match(/HTTP [0-9]{3}/)?.[0]||'validation or connection');process.exitCode=1}).finally(()=>db.$disconnect())

// 合成响应，不访问网络、不读取真实订单。
const ts=require('typescript'),fs=require('fs'),test=require('node:test'),assert=require('node:assert/strict')
const order='000-0000000-0000000'
const config={marketplaceId:'US',credentials:{lwaClientId:'fixture',lwaClientSecret:'fixture',lwaRefreshToken:'fixture'}}
function adapter(request,waits=[]){
 function load(name){
  const out={}
  const js=ts.transpileModule(fs.readFileSync('src/lib/sync/adapters/'+name+'.ts','utf8'),{compilerOptions:{module:1,target:9,esModuleInterop:true}}).outputText
  new Function('exports','require','fetch','setTimeout',js)(out,n=>n==='./base'?load('base'):require(n),async(url,opt)=>{
   assert.equal(opt.redirect,'error')
   if(url.includes('/auth/o2/token'))return Response.json({access_token:'fixture',expires_in:3600})
   assert.equal(opt.method,'GET')
   return request(new URL(url))
  },(fn,ms)=>{waits.push(ms);fn()})
  return out
 }
 const a=load('amazon').amazonAdapter
 a.log=()=>{}
 return a
}
const header=()=>Response.json({payload:{AmazonOrderId:order,MarketplaceId:'US',OrderStatus:'Shipped'}})
const page=(id,next,overrides={})=>Response.json({payload:{AmazonOrderId:order,OrderItems:[{OrderItemId:id,QuantityOrdered:2,SellerSKU:'sku-'+id}],NextToken:next,...overrides}})
test('read every item page once after rate limit',async()=>{
 const waits=[]
 let calls=0
 const a=adapter(url=>{
   if(url.pathname.endsWith(order))return header()
   if(!calls++)return new Response('',{status:429,headers:{'retry-after':'5'}})
   if(calls===2)return page('one','next+token')
   assert.equal(url.searchParams.get('NextToken'),'next+token')
   return page('two')
 },waits)
 const data=await a.fetchOrderDetail(order,config)
 assert.deepEqual(waits,[5000])
 assert.deepEqual(data.items.map(i=>i.sku),['sku-one','sku-two'])
 assert.equal(data.marketplaceId,'US')
})
test('reject wrong marketplace, cross-order items, duplicates and repeated cursor',async()=>{
 await assert.rejects(adapter(header).fetchOrderDetail(order,{...config,marketplaceId:'UK'}),/站点归属/)
 for(const bad of [()=>page('two',null,{AmazonOrderId:'other'}),()=>page('one'),()=>page('two','next')]){
   const a=adapter(url=>url.pathname.endsWith(order)?header():url.search?bad():page('one','next'))
   await assert.rejects(a.fetchOrderDetail(order,config),/订单行/)
 }
})
test('configuration mismatch stops before network',async()=>{
 let n=0
 await assert.rejects(adapter(()=>n++).fetchOrderDetail(order,{...config,credentials:{...config.credentials,marketplaceId:'UK'}}),/配置不一致/)
 assert.equal(n,0)
})
test('Amazon marketplace cannot seed a seller identity',()=>{
  const out={}
  new Function('exports',ts.transpileModule(fs.readFileSync('src/lib/sync/retail-scope.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText)(out)
  assert.equal(out.initialShopId('amazon','us'),null)
  assert.equal(out.initialShopId('shopify','store'),'store')
})

const fbaRow=sku=>({sellerSku:sku,totalQuantity:12,inventoryDetails:{
  fulfillableQuantity:4,inboundWorkingQuantity:1,inboundShippedQuantity:2,inboundReceivingQuantity:1,
  reservedQuantity:{totalReservedQuantity:3},unfulfillableQuantity:{totalUnfulfillableQuantity:1}}})
function fbaPage(rows,nextToken,site='US'){
 return Response.json({payload:{granularity:{granularityId:site,granularityType:'Marketplace'},inventorySummaries:rows},
   pagination:nextToken?{nextToken}:undefined})
}
test('FBA requests details across pages and keeps reserved and inbound separate',async()=>{
 let calls=0
 const a=adapter(url=>{
   assert.equal(url.searchParams.get('details'),'true')
   assert.equal(url.searchParams.get('marketplaceIds'),'US')
   if(!calls++)return fbaPage([fbaRow('one')],'a+b')
   assert.equal(url.searchParams.get('nextToken'),'a+b')
   return fbaPage([fbaRow('two')])
 })
 const rows=await a.fetchInventorySnapshots(config)
 assert.equal(rows.length,2)
 assert.deepEqual(rows.map(r=>[r.availableQty,r.inboundQty,r.reservedQty,r.fcDetail.totalQuantity,r.fcDetail.unfulfillableQuantity]),
   [[4,4,3,12,1],[4,4,3,12,1]])
})
test('FBA incomplete page, malformed numbers, wrong site, repeated token or SKU abort before mirror write',async()=>{
 for(const reply of [
   ()=>fbaPage([fbaRow('one')],'repeat'),()=>fbaPage([fbaRow('one')],undefined,'UK'),
   ()=>fbaPage([fbaRow('one'),fbaRow('one')]),()=>fbaPage([{sellerSku:'one'}]),
   ()=>fbaPage([fbaRow('')]),()=>fbaPage([{...fbaRow('one'),inventoryDetails:{...fbaRow('one').inventoryDetails,fulfillableQuantity:-1}}]),
   ()=>Response.json({payload:{}})
 ])await assert.rejects(adapter(reply).fetchInventorySnapshots(config))
})
test('listing snapshots reject wrong site, truncated pages and repeated cursor',async()=>{
 const cfg={...config,credentials:{...config.credentials,sellerId:'DEMO'}}
 const line=(sku,marketplaceId='US')=>({sku,summaries:[{marketplaceId,asin:'item'}]})
 for(const reply of [()=>Response.json({items:[line('one','CA')]}),()=>Response.json({items:[line('one'),line('one')]}),
   ()=>Response.json({items:[],pagination:{nextToken:'repeat'}}),()=>Response.json({errors:[{}]})]){
   await assert.rejects(adapter(reply).fetchListingSnapshots(cfg))
 }
 const rows=await adapter(()=>Response.json({items:[line('one')]})).fetchListingSnapshots(cfg)
 assert.equal(rows[0].asin,'item')
})
test('listing absence and ASIN conflicts are distinct',()=>{
 const out={}
 const js=ts.transpileModule(fs.readFileSync('src/lib/ads/listing-scope.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText
 new Function('exports',js)(out)
 const item={sku:'one',asin:'a',marketplaceId:'US',platformCode:'amazon'}
 const result=out.listingScope('US',[item],[{sku:'one',asin:'b'},{sku:'two',asin:'a'}])
 assert.equal(result.counts.conflicts,1)
 assert.equal(result.counts.absent,1)
 assert.throws(()=>out.listingScope('UK',[item],[]))
})
test('order product review separates same SKU conflicts, missing detail and cross-account profit',()=>{
 const out={}
 const js=ts.transpileModule(fs.readFileSync('src/lib/ads/listing-scope.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText
 new Function('exports',js)(out)
 const row={sku:'A',asin:'B000000001',platformCode:'amazon',marketplaceId:'US'}
 const live=[row,{...row,sku:'B'}]
 const scope=out.listingScope('US',[row,{...row,sku:'B',asin:'B000000002'}],live)
 const order={platformAccountId:'a',profitDetails:[{platformAccountId:'a',sku:'A'}]}
 const item={sku:'A',platformProductId:row.asin,quantity:1}
 const result=out.orderProductReview(scope,live,[
   {...order,items:[]},{...order,items:[item]},{...order,items:[item,{...item,sku:'B'}]},
   {...order,items:[item],platformAccountId:'b'},{...order,items:[{...item,platformProductId:'B000000003'}]},
   {...order,items:[{...item,platformProductId:'12345678901234'}]}])
 assert.equal(result.profitRows,6)
 assert.equal(result.profitNeedsReview,5)
 assert.equal(result.missingItems,1)
 assert.equal(result.listingConflicts,1)
 assert.equal(result.mismatch,1)
 assert.equal(result.incomplete,1)
})

const financeConfig={...config,marketplaceId:'ATVPDKIKX0DER',credentials:{...config.credentials,sellerId:'fixture'}}
const money=currencyAmount=>({currencyAmount,currencyCode:'USD'})
const tx={transactionId:'t',postedDate:'2025-01-02T00:00:00Z',
 sellingPartnerMetadata:{sellingPartnerId:'fixture',marketplaceId:financeConfig.marketplaceId},
 relatedIdentifiers:[{relatedIdentifierName:'ORDER_ID',relatedIdentifierValue:order}],
 totalAmount:money(9.99),breakdowns:[{breakdownAmount:money(10),breakdowns:[{breakdownAmount:money(10)}]},{breakdownAmount:money(-.01)}]}
const audit=request=>adapter(request).fetchUsFinanceAudit(financeConfig,new Date('2025-01-01'),new Date('2025-01-03'))
const ledger=(transactions,nextToken)=>Response.json({payload:{transactions,nextToken}})
test('finance follows empty page and counts top level once',async()=>{
 const rows=await audit(url=>{
  assert.equal(url.searchParams.get('marketplaceId'),financeConfig.marketplaceId)
  return url.searchParams.has('nextToken')?ledger([tx,tx,{...tx,transactionId:'u',relatedIdentifiers:[],totalAmount:money(7)}]):ledger([],'next')
 })
 assert.deepEqual(rows.map(r=>[r.orderId,r.balanced]),[[order,true],[null,false]])
})
test('finance fails closed on mixed scope, conflict, precision and loops',async()=>{
 for(const patch of [{sellingPartnerMetadata:{...tx.sellingPartnerMetadata,sellingPartnerId:'other'}},
 {marketplaceDetails:{marketplaceId:'other'}},{totalAmount:money(.001)},{totalAmount:{currencyCode:'CAD',currencyAmount:1}},
 {postedDate:'2025-01-04'},{relatedIdentifiers:[...tx.relatedIdentifiers,{relatedIdentifierName:'ORDER_ID',relatedIdentifierValue:'other'}]}])
   await assert.rejects(audit(()=>ledger([{...tx,...patch}])))
 await assert.rejects(audit(()=>ledger([tx,{...tx,transactionStatus:'changed'}])))
 await assert.rejects(audit(()=>ledger([],'loop')))
})

const orderPage=(Orders,NextToken)=>Response.json({payload:{Orders,NextToken}})
const remote={MarketplaceId:'US',AmazonOrderId:order,PurchaseDate:'2025-01-01'}
test('concurrent order windows retain separate cursors across empty and short pages',async()=>{
 let request=0
 const a=adapter(url=>{
   if(!request++)return orderPage([],'a')
   if(request===2)return orderPage([remote],'b')
   assert.equal(url.searchParams.get('NextToken'),request===3?'a':'b')
   return orderPage([remote])
 })
 const x={page:1},y={page:1}
 for(const q of [x,y]){
   await a.fetchOrders(q,config)
   assert.equal(q.hasMore,true)
   q.page++
 }
 for(const q of [x,y]){
   assert.equal((await a.fetchOrders(q,config)).length,1)
   assert.equal(q.hasMore,false)
 }
})
test('reject repeated cursor, invalid response and mixed sites before checkpoint',async()=>{
 const a=adapter(()=>orderPage([],'same')),q={page:1}
 await a.fetchOrders(q,config)
 q.page++
 await assert.rejects(a.fetchOrders(q,config))
 await assert.rejects(a.fetchOrders({...q},config))
 await assert.rejects(adapter(()=>orderPage([{...remote,MarketplaceId:'other'}])).fetchOrders({},config))
 await assert.rejects(adapter(()=>Response.json({payload:{}})).fetchOrders({},config))
})

test('strict US recovery rejects incomplete prices and shipment counts',async()=>{
 const amount={CurrencyCode:'USD',Amount:'3.25'}
 const load=(count,price)=>adapter(url=>url.pathname.endsWith(order)?
   Response.json({payload:{AmazonOrderId:order,OrderStatus:'Shipped',MarketplaceId:financeConfig.marketplaceId,
     PurchaseDate:'2026-01-01',NumberOfItemsShipped:count,OrderTotal:amount}}):
   page('one',undefined,{OrderItems:[{OrderItemId:'one',QuantityOrdered:2,SellerSKU:'sku',ASIN:'fixture',ItemPrice:price}]})).fetchOrderDetail(order,financeConfig,true)
 assert.equal((await load(2,amount)).items.length,1)
 await assert.rejects(load(1,amount))
 await assert.rejects(load(2,null))
 await assert.rejects(load(2,{...amount,Amount:'3.25abc'}))
})

test('transaction and item fee trees are checked separately without counting parents twice',async()=>{
 const part=(breakdownType,n,breakdowns)=>({breakdownType,breakdownAmount:money(n),breakdowns})
 const breakdowns=[part('Fees',-3,[part('Commission',-1),part('FBAPerUnitFulfillmentFee',-2)])]
 const item={totalAmount:money(-3),breakdowns}
 const [row]=await audit(()=>ledger([{...tx,items:[item,item]}]))
 assert.deepEqual(row.fees,{commission:true,fba:true,other:false,nestedMismatch:false})
 assert.equal(row.balanced,true)
 const [bad]=await audit(()=>ledger([{...tx,items:[{...item,totalAmount:money(1)}]}]))
 assert.equal(bad.fees.nestedMismatch,true)
 assert.equal(bad.balanced,true)
 await assert.rejects(audit(()=>ledger([{...tx,items:[{breakdowns:'invalid'}]}])))
})

test('commission evidence requires a single non-positive charge and a complete product context per item',async()=>{
 const item={contexts:[{contextType:'ProductContext',sku:'sample',asin:'product',quantityShipped:2}],
   totalAmount:money(-1.23),breakdowns:[{breakdownType:'Commission',breakdownAmount:money(-1.23)}]}
 const read=async items=>(await audit(()=>ledger([{...tx,items}])))[0].commissionLines
 assert.deepEqual(await read([item]),[{sku:'sample',asin:'product',quantity:2,cents:123}])
 assert.equal(await read([item,{...item,contexts:[]}]),null)
 assert.equal(await read([{...item,breakdowns:[...item.breakdowns,...item.breakdowns]}]),null)
 assert.equal(await read([{...item,breakdowns:[{breakdownType:'Commission',breakdownAmount:money(1)}]}]),null)
})

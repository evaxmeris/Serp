const test=require('node:test'),assert=require('node:assert/strict')
const ts=require('typescript'),lib={}
new Function('exports',ts.transpileModule(require('fs').readFileSync('src/lib/ads/stock-cover.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText)(lib)
test('decimal daily sales at exact lead threshold do not add a phantom unit',()=>{
 const exact=lib.stockCover(14,0.14,100,0)
 assert.equal(exact.gap,0)
 assert.equal(exact.risk,false)
 const buffer=lib.stockCover(14,0.14,100,1)
 assert.equal(buffer.gap,1)
 assert.equal(buffer.risk,false)
 assert.equal(lib.stockCover(14,0.14000001,100,0).risk,true)
 assert.equal(lib.stockCover(0,1e-7,2,0).gap,1)
 assert.equal(lib.stockCover(1,1,Number.MAX_SAFE_INTEGER,1),null)
})
test('increment uses only available units beyond lead and safety demand',()=>{
 const result=lib.stockCover(20,1.25,10,2,6)
 assert.equal(result.demand,15)
 assert.equal(result.headroom,5)
 assert.equal(result.projectedGap,1)
 assert.equal(result.gap,0)
 assert.equal(lib.stockCover(20,1.25,10,2,5).projectedGap,0)
 assert.equal(lib.stockCover(10,1.25,10,2,6).projectedGap,11)
 for(const n of [-1,0.1,NaN,Infinity,Number.MAX_SAFE_INTEGER])assert.equal(lib.stockCover(20,1,10,2,n),null)
})
test('FBA compares matching products only and never treats absent quantities as zero',()=>{
 const diff={}
 new Function('exports',ts.transpileModule(require('fs').readFileSync('src/lib/ads/inventory-diff.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText)(diff)
 const row={sku:'A',asin:'item',fnsku:'x',availableQty:8,reservedQty:1,inboundQty:0}
 const local=[row,{...row,sku:'B'},{...row,sku:'C'}]
 const live=[{...row,availableQty:2},{...row,sku:'B',fnsku:'y'},{...row,sku:'D'}]
 const result=diff.inventoryDiff(local,live)
 assert.equal(result.changed,1)
 assert.deepEqual(result.items.map(r=>[r.status,r.delta]),[['数量变化',-6],['标识待核对',null],['仅 ERP',null],['仅平台',null]])
 assert.throws(()=>diff.inventoryDiff(local,[row,row]))
})
test('legacy scope binds account, configuration and both versions without exposing seller IDs',()=>{
 const load=name=>{
  const out={}
  const js=ts.transpileModule(require('fs').readFileSync('src/lib/ads/'+name+'.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText
  new Function('exports','require',js)(out,n=>n==='./inventory-diff'?load('inventory-diff'):require(n))
  return out
 }
 const {inventoryReview}=load('inventory-review')
 const account={id:'fixture',shopId:'seller-fixture',updatedAt:new Date(1)}
 const scope={marketplaceId:'us',configId:'cfg',version:new Date(1),sealed:true,sellerId:account.shopId,configuredSite:'us',accounts:[account]}
 const row={sku:'A',asin:'item',fnsku:'fn',availableQty:10,reservedQty:2,inboundQty:0}
 const local={...row,id:'old',updatedAt:new Date(2),fcDetail:null}
 const live={...row,platformCode:'amazon',marketplaceId:'us'}
 const review=(s={},l={},r={})=>inventoryReview({...scope,...s},[{...local,...l}],[{...live,...r}]).review
 const token=review().digest
 assert.match(token,/^[a-f0-9]{64}$/)
 assert.doesNotMatch(JSON.stringify(review()),/seller-fixture/)
 for(const changed of [review({version:new Date(2)}),review({accounts:[{...account,id:'other'}]}),
   review({},{updatedAt:new Date(3)}),review({},{},{reservedQty:0})])assert.notEqual(changed.digest,token)
 for(const blocked of [review({sealed:false}),review({accounts:[account,account]}),review({sellerId:'us'}),
   review({},{fcDetail:{ownerKey:'other'}}),review({},{},{fnsku:'other'})])assert.equal(blocked.digest,null)
 assert.throws(()=>review({},{},{marketplaceId:'uk'}))
})
test('inventory review counts each dimension once and does not infer unavailable evidence',()=>{
 const diff={}
 new Function('exports',ts.transpileModule(require('fs').readFileSync('src/lib/ads/inventory-diff.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText)(diff)
 assert.deepEqual(diff.inventoryReviewFlags({status:'仅 ERP',live:null}),['库存差异'])
 assert.deepEqual(diff.inventoryReviewFlags({status:'一致',live:[2,0,0]}),[])
 assert.deepEqual(diff.inventoryReviewFlags({status:'数量变化',live:[0,0,0]},'标识缺失',
   {cost:'缺参考成本',ledgerStatus:'无台账'},['缺平台费','缺广告费分摊']),
   ['FBA 可售为零','库存差异','清单待核对','成本或台账待核对','利润明细待核对'])
})

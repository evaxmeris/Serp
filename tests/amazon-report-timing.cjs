const test=require('node:test'),assert=require('node:assert/strict')
const ts=require('typescript'),lib={}
new Function('exports',ts.transpileModule(require('fs').readFileSync('src/lib/ads/report-timing.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText)(lib)
const period={startDate:'2026-03-08',endDate:'2026-03-08'}
test('Pacific report dates span the daylight saving transition',()=>{
  for(const [stamp,expected] of [['2026-03-08T07:59:59Z','before'],['2026-03-08T08:00:00Z','during'],
    ['2026-03-09T06:59:59Z','during'],['2026-03-09T07:00:00Z','after']]){
    assert.equal(lib.mirrorTiming(stamp,period),expected)
  }
})
test('hidden field and missing period do not imply a missing snapshot',()=>{
  assert.equal(lib.mirrorTiming(undefined,period),null)
  assert.equal(lib.mirrorTiming(null),null)
  assert.equal(lib.mirrorTiming(null,period),'missing')
  assert.equal(lib.mirrorTiming('invalid',period),'missing')
})
test('previous full seven days do not overlap across leap days or Pacific clock changes',()=>{
 for(const [startDate,endDate,from,to] of [
   ['2024-03-01','2024-03-07','2024-02-23','2024-02-29'],
   ['2026-03-12','2026-03-18','2026-03-05','2026-03-11'],
   ['2027-01-02','2027-01-08','2026-12-26','2027-01-01']
 ])assert.deepEqual(lib.precedingWeek({startDate,endDate}),{startDate:from,endDate:to})
})
test('snapshot timing counts unique order SKUs with Pacific boundaries and rejects future dates',()=>{
 const dates=new Map([['A',new Date('2026-03-08T07:59:59Z')],['B',new Date('2026-03-09T06:59:59Z')],
  ['C',new Date('2026-03-09T07:00:00Z')],['D',null],['E',new Date('2027-01-01')],['F',new Date(NaN)]])
 assert.deepEqual(lib.snapshotTiming(['A','A','B','C','D','E','F','G'],dates,period,new Date('2026-03-10')),
  {before:1,during:1,after:1,missing:3,unavailable:1})
})
test('operating checks separate missing, partial, zero inventory and fee evidence',()=>{
 const sample={...period,shipped:3,sampled:1,periodSampled:3,availability:{positive:2,zero:0,unverified:0},
  batches:{quantityMatched:3},allocation:{positive:3,zero:0,review:0,missing:0}}
 assert.deepEqual(lib.operatingChecks(period,sample),[])
 assert.match(lib.operatingChecks(period,{...sample,startDate:'2025-01-01'})[0],/同期/)
 assert.match(lib.operatingChecks(period,{...sample,periodSampled:0})[0],/发货样本/)
 const notes=lib.operatingChecks(period,{...sample,periodSampled:2,availability:{zero:1,unverified:1,positive:0},allocation:{missing:1}})
 for(const expected of ['抽样','零库存','ASIN','利润批次','广告费'])assert(notes.some(n=>n.includes(expected)))
 assert.equal(lib.operatingChecks(period,{...sample,availability:undefined}).length,1)
})
test('archive shortcuts use the previous Pacific calendar date on 23 and 25 hour days',()=>{
 for(const [stamp,today,yesterday] of [['2026-03-09T07:10:00Z','2026-03-09','2026-03-08'],['2026-11-02T07:50:00Z','2026-11-01','2026-10-31']]){
   assert.equal(lib.archiveDayLabel(new Date(stamp),false),today)
   assert.equal(lib.archiveDayLabel(new Date(stamp),true),yesterday)
 }
})
test('profit review separates duplicate products, mixed zero and unverifiable stock',()=>{
  const a={sku:'a',asin:'A'},b={sku:'b',asin:'B'}
  const stock=new Map([[JSON.stringify(['a','A']),'可售 0 件 · 同步 fixture']])
  assert.match(lib.productReview([a,b],stock),/多商品组.*零库存.*补查.*成本/)
  assert.doesNotMatch(lib.productReview([a,a],stock),/多商品组|补查/)
  assert.match(lib.productReview([]),/暂无法判断利润/)
})
test('group checks distinguish unknown and empty product sets without borrowing inventory',()=>{
 const stock=new Map([[JSON.stringify(['other','B000000001']),'可售 0 件']])
 assert.match(lib.productReview(undefined,stock),/未核验.*成交 SKU/)
 assert.match(lib.productReview([],stock),/未找到.*历史投放/)
 const items=['a','b','c'].map(sku=>({sku,asin:'B000000001'}))
 for(const [i,status] of ['ASIN 未核实','无同店快照','快照超过 24 小时'].entries()){
   stock.set(JSON.stringify([items[i].sku,items[i].asin]),status)
 }
 const notes=lib.productReview(items,stock)
 assert.match(notes,/映射.*店铺绑定.*更新快照/)
 assert.doesNotMatch(notes,/零库存/)
})
test('shop overlap is not a substitute for the separate period profit sample',()=>{
 const data={...period,shipped:146,sampled:0,periodSampled:100}
 assert.match(lib.orderSampleLabel(period,data),/利润抽样 100 单，未抽到 46 单/)
 assert.match(lib.orderSampleLabel(period,{...data,periodSampled:undefined}),/利润样本未核实/)
 assert.match(lib.operatingChecks(period,{...data,periodSampled:undefined,sampled:99})[0],/财务查看权限/)
 for(const bad of [{sampled:-1},{periodSampled:101},{shipped:1},{startDate:'2025-01-01'}])
   assert.equal(lib.orderSampleLabel(period,{...data,...bad}),'同期发货样本未核实')
})
test('zero fee allocations are not evidence of zero campaign spending',()=>{
 const sample={...period,shipped:2,sampled:0,periodSampled:2,batches:{quantityMatched:2},
   availability:{positive:2,unverified:0,zero:0},allocation:{zero:1,positive:1,missing:0,review:0}}
 assert.match(lib.operatingChecks(period,sample).join(''),/1 单广告费分摊为零.*不能据此/)
})
test('operating review separates distinct SKUs from orders and reconciles fee reasons',()=>{
 const data={...period,shipped:6,sampled:0,periodSampled:6,batches:{quantityMatched:5},
   availability:{positive:1,unverified:2,zero:7},allocation:{zero:1,positive:1,missing:1,review:2},
   allocationIssues:{productMismatch:1,productUnknown:0,currency:0,invalid:0,negative:1}}
 const notes=()=>lib.operatingChecks(period,data).join('；')
 assert.match(notes(),/零库存 SKU 7 个.*未核实库存的 SKU 2 个.*未通过 1 单.*缺失 1 单，异常 2 单.*商品 SKU 不符 1 单.*负数待核对 1 单/)
 data.allocationIssues.negative=8
 assert.match(notes(),/异常原因与分摊异常单数不符/)
 assert.doesNotMatch(notes(),/8 单/)
 data.allocation.review=10
 assert.match(notes(),/分摊统计不完整/)
 assert.doesNotMatch(notes(),/异常 10 单|分摊为零/)
})

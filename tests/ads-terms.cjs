// 使用合成数据核对重复词合并、比例和缺失字段。
const test=require('node:test'),assert=require('node:assert/strict')
const ts=require('typescript'),lib={}
new Function('exports',ts.transpileModule(require('fs').readFileSync('src/lib/ads/term-insights.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText)(lib)
const review={}
new Function('exports','require',ts.transpileModule(require('fs').readFileSync('src/lib/ads/term-review.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText)(review,name=>{assert.equal(name,'./term-insights');return lib})
const row={customerSearchTerm:' Test ',clicks:5,spend:0.1+0.2,attributedSales7d:1}
test('aggregate before ratios and require maturity',()=>{
  const d=lib.termInsights([row,{...row,customerSearchTerm:'test',spend:0.2,attributedSales7d:0}])
  assert.equal(d.excluded,0)
  assert.equal(d.items.length,1)
  const r=d.items[0]
  assert.deepEqual([r.clicks,r.spend,r.acos,r.roas,r.cpc],[10,.5,50,2,.05])
  assert.equal(lib.signal(r,50,10,false),'观察')
  assert.equal(lib.signal(r,50,11,true),'观察')
  assert.equal(lib.signal(r,50,10,true),'达标候选')
  assert.equal(lib.signal(r,40,10,true),'超目标')
})
test('missing sales never become zero',()=>{
  const d=lib.termInsights([{...row,attributedSales7d:null},{...row,spend:-1},{...row,attributedSales7d:0}])
  assert.equal(d.excluded,2)
  assert.equal(d.items[0].acos,null)
  assert.equal(lib.signal(d.items[0],40,5,true),'花费无销售')
})
test('check source row counts and totals before filtering, reject absent or inconsistent summaries',()=>{
  const data=lib.termInsights([row,{...row,spend:.705}])
  const summary={clicks:10,spend:1.01,sales:2}
  assert.deepEqual(lib.reconcileTerms(data,2,summary),[])
  assert.deepEqual(lib.reconcileTerms(data,1,{...summary,spend:1,clicks:9,sales:null}),['有效行数','点击量','花费','销售额'])
  assert.deepEqual(lib.reconcileTerms(data,2,null),['点击量','花费','销售额'])
})
test('review export preserves quoted terms, neutralizes formulas and leaves decisions blank',()=>{
  const item=lib.termInsights([row]).items[0]
  const csv=review.reviewCsv([{...item,term:' =x,"a"',status:'超目标'}],'@test','20','5')
  assert.ok(csv.includes("'@test"))
  assert.ok(csv.includes("' =x,\"\"a\"\""))
  assert.ok(csv.endsWith(',"","",""'))
})
test('separate opposing results for identical terms in different groups without exposing IDs',()=>{
  const base={campaignId:'9007199254740999',adGroupId:'9007199254740992',campaignName:'A',adGroupName:'B',searchTerm:'same',clicks:15,cost:4,sales7d:0}
  const groups=lib.termSources([base,{...base,adGroupId:'9007199254740993',sales7d:30}])
  assert.deepEqual(groups.map(g=>lib.signal(g.items[0],20,10,true)),['花费无销售','达标候选'])
  assert.doesNotMatch(JSON.stringify(groups),/9007199/)
  assert.deepEqual(lib.termSources([base,{...base,campaignName:null}]),[])
})
test('optional order and impression totals never infer a missing value as zero',()=>{
 const complete={...row,orders:0,impressions:10}
 const full=lib.termInsights([complete,{...complete,orders:1}]).items[0]
 assert.equal(full.orders,1)
 assert.equal(full.impressions,20)
 const partial=lib.termInsights([complete,row]).items[0]
 assert.equal(partial.orders,undefined)
 assert.equal(partial.impressions,undefined)
})
test('manual review rejects overlapping batches and exports only selected receipts',()=>{
 const drafts=review.recordDecisions(new Map(),['Test'],'拟否定','=manual','30','5')
 assert.throws(()=>review.recordDecisions(drafts,['other','Test'],'继续观察','','30','5'))
 assert.equal(drafts.size,1)
 const item=lib.termInsights([row]).items[0]
 assert.match(review.reviewCsv([item],'fixture','30','5','group',drafts),/拟否定","'=manual/)
 assert.doesNotMatch(review.reviewCsv([{...item,term:'other'}],'fixture','30','5','group',drafts),/manual/)
})
test('source ordinals survive reordering and duplicate group names',()=>{
 const a={campaignId:'10',adGroupId:'100',campaignName:'same',adGroupName:'same',searchTerm:'one',clicks:2,cost:1,sales7d:0}
 const b={...a,campaignId:'11',searchTerm:'two'}
 assert.deepEqual(lib.termSources([b,a]),lib.termSources([a,b]))
 assert.deepEqual(lib.termSources([b,a]).map(g=>[g.ordinal,g.items[0].term]),[[1,'one'],[2,'two']])
})
test('archived seven-day orders and impressions reconcile independently',()=>{
 const data=lib.termInsights([{...row,purchases7d:2,impressions:40}])
 const summary={orders:2,impressions:40,clicks:5,spend:.3,sales:1}
 assert.deepEqual(lib.reconcileTerms(data,1,summary),[])
 assert.deepEqual(lib.reconcileTerms(data,1,{...summary,orders:1,impressions:20}),['订单量','曝光量'])
 assert.deepEqual(lib.reconcileTerms(lib.termInsights([row]),1,{...summary,orders:0,impressions:0}),['订单量','曝光量'])
})
test('manual review flags opposing actions without blocking observation',()=>{
 assert.ok(review.reviewDifference('达标候选','拟否定'))
 assert.ok(review.reviewDifference('花费无销售','拟加精准词'))
 assert.ok(review.reviewDifference('观察','拟调整出价'))
 assert.equal(review.reviewDifference('达标候选','暂不处理'),null)
 assert.equal(review.reviewDifference('超目标','拟调整出价'),null)
})
test('receipt CSV cells preserve quotes and neutralize spreadsheet formulas',()=>{
 for(const text of ['=1+1','\t+2',' @sample','＝value','-1'])assert.equal(review.reviewCell(text).slice(0,2),'"\'')
 assert.equal(review.reviewCell('a,"b"'),'"a,""b"""')
})
test('online and archived selection totals use micro units and a weighted ratio',()=>{
  assert.deepEqual(lib.termAmounts([{spend:.1,sales:.5},{spend:.2,sales:0}]),{spend:.3,sales:.5,acos:60})
  assert.equal(lib.termAmounts([{spend:1,sales:0}]).acos,null)
  assert.equal(lib.termAmounts([{spend:.000001,sales:.000002}]).acos,50)
  assert.throws(()=>lib.termAmounts([{spend:1e10,sales:1}]),/超限/)
})
test('conversion uses total clicks, incomplete orders stay unknown',()=>{
  assert.deepEqual(lib.termConversions([{clicks:1,orders:1},{clicks:39,orders:0}]),{clicks:40,orders:1,conversion:2.5})
  assert.deepEqual(lib.termConversions([{clicks:1,orders:1},{clicks:2}]),{clicks:3,orders:null,conversion:null})
  assert.equal(lib.termConversions([{clicks:0,orders:1}]).conversion,null)
  assert.equal(lib.termConversions([{clicks:2,orders:0}]).conversion,0)
  assert.throws(()=>lib.termConversions([{clicks:Number.MAX_SAFE_INTEGER},{clicks:1}]),/超限/)
})
test('archive rates distinguish zero from undefined denominators',()=>{
  assert.deepEqual(lib.termRates({clicks:0,orders:0,spend:0,impressions:40}),{ctr:'0.00',cvr:null,cpc:null})
  assert.deepEqual(lib.termRates({clicks:4,orders:0,spend:1}),{ctr:null,cvr:'0.00',cpc:'0.25'})
})
test('ACoS puts no sales last in either direction including zero spend',()=>{
  for(const sort of ['ACoS 升序','ACoS 降序']){
    const rank=acos=>review.receiptRank({acos},sort)
    assert.deepEqual([null,20,0].sort((a,b)=>rank(a)-rank(b)),sort==='ACoS 升序'?[0,20,null]:[20,0,null])
  }
})
test('zero-order screening excludes unknown orders and includes exact thresholds',()=>{
  const match=row=>review.matchesPerformance({clicks:20,spend:10,...row},{minClicks:20,minSpend:10,zeroOrders:true})
  assert.equal(match({}),false)
  assert.equal(match({orders:0}),true)
  assert.equal(match({orders:0,spend:9.999999}),false)
  assert.equal(match({orders:0,clicks:19}),false)
})
test('ACoS cap includes exact boundary and zero but excludes unknown and above cap',()=>{
  const match=(acos,maxAcos)=>review.matchesPerformance({clicks:10,spend:1,acos},{maxAcos})
  assert.equal(match(null,100),false)
  assert.equal(match(0,0),true)
  assert.equal(match(7/100*100,7),true)
  assert.equal(match(7.001,7),false)
})
test('above cap and spent without sales are distinct',()=>{
  const match=(row,f)=>review.matchesPerformance({clicks:1,spend:1,...row},f)
  const above={mode:'above',maxAcos:20},waste={mode:'waste'}
  assert.equal(match({acos:null,sales:0},above),false)
  assert.equal(match({acos:20},above),false)
  assert.equal(match({acos:20.001},above),true)
  assert.equal(match({sales:0},waste),true)
  assert.equal(match({sales:0,spend:0},waste),false)
  assert.equal(match({},waste),false)
})
test('selected export preserves scope while all drafts discard hidden filters',()=>{
  const item=lib.termInsights([row]).items[0]
  const csv=allDrafts=>review.reviewCsv([item],'fixture','30','5','group',new Map(),{
    sort:'点击降序',performance:{mode:'above',maxAcos:15,minClicks:2,minSpend:1},
    search:' =query',filter:'超目标',state:'配置',allDrafts})
  assert.match(csv(false),/当前勾选","'=query","配置","超目标","1","2","否","15","超过上限","点击降序/)
  assert.match(csv(true),/本组全部登记","","","","0","0","否","","不限","点击降序/)
  assert.doesNotMatch(csv(true),/=query|超过上限/)
})
test('compare only distinct verified same-window reports and weight ratios by sales',()=>{
 const archive={id:'a',accountId:'shop',accountVersion:'1',startDate:'2026-11-01',endDate:'2026-11-07'}
 const a={archive,source:'API',issues:[],...lib.termInsights([row,{...row,customerSearchTerm:'other',spend:1.7,attributedSales7d:9}])}
 const b={...a,archive:{...archive,id:'b'},...lib.termInsights([{...row,attributedSales7d:0}])}
 const result=lib.compareTermVersions(a,b)
 assert.equal(result.added,1)
 assert.equal(result.removed,0)
 assert.equal(result.changed,1)
 assert.deepEqual(result.largest,[{term:'Test',spend:0,sales:1}])
 assert.equal(result.current.acos,20)
 assert.equal(result.baseline.acos,null)
 assert.equal(result.current.orders,null)
 for(const bad of [a,{...b,issues:['明细']},{...b,source:'MANUAL_UPLOAD'},{...b,excluded:1},
   {...b,archive:{...b.archive,accountId:'other'}},{...b,archive:{...b.archive,accountVersion:'2'}},{...b,archive:{...b.archive,startDate:'2026-10-31'}}]){
   assert.equal(lib.compareTermVersions(a,bad),null)
 }
})
test('revision ranking matches case-insensitive terms and never infers zero for absent rows',()=>{
 const make=(id,items)=>({archive:{accountId:'shop',accountVersion:'1',startDate:'2026-12-01',endDate:'2026-12-07',id},
   source:'API',issues:[],...lib.termInsights(items)})
 const items=Array.from({length:7},(_,n)=>({...row,customerSearchTerm:'ITEM '+n,spend:n+1}))
 const baseline=make('old',[...items,{...row,customerSearchTerm:'removed',spend:500}])
 const current=make('new',items.map(r=>({...r,customerSearchTerm:r.customerSearchTerm.toLowerCase(),spend:0})))
 const result=lib.compareTermVersions(current,baseline)
 assert.equal(result.removed,1)
 assert.equal(result.changed,7)
 assert.deepEqual(result.largest.map(r=>r.spend),[-7,-6,-5,-4,-3])
})
test('target scenario uses combined sales and spend and handles no sales without division by zero',()=>{
 const rows=[{spend:10,sales:0},{spend:10,sales:50}]
 assert.match(lib.targetGap(rows,30),/超目标 \$5\.00.*还需销售额 \$16\.67/)
 assert.match(lib.targetGap([rows[0]],30),/还需销售额 \$33\.33/)
 assert.match(lib.targetGap(rows,40),/未超目标/)
 assert.match(lib.targetGap([rows[1]],30),/未超目标/)
 for(const goal of [NaN,0,-10,Infinity,1e-300])assert.equal(lib.targetGap(rows,goal),null)
 assert.equal(lib.targetGap([],30),null)
 assert.equal(lib.targetGap([{spend:0,sales:0}],30),null)
})
test('group ranking metrics merge same-term rows within each source, never across duplicate names',()=>{
 const base={campaignId:'1',adGroupId:'2',campaignName:'same',adGroupName:'same',searchTerm:' A ',clicks:4,cost:2,sales7d:0}
 const groups=lib.sourcePerformance(lib.termSources([base,{...base,searchTerm:'a',sales7d:20},
   {...base,searchTerm:'b',cost:6},{...base,adGroupId:'3'}]))
 assert.equal(groups.length,2)
 assert.deepEqual(groups.map(g=>[g.terms,g.spend,g.sales,g.acos,g.zeroTerms,g.zeroSpend]),
   [[2,10,20,50,1,6],[1,2,0,null,1,2]])
 assert.notEqual(groups[0].label,groups[1].label)
})
test('source comparison weights zero-sales spend by all selected spend and preserves an undefined ratio',()=>{
 const totals=lib.sourceTotals([{spend:12,sales:0,zeroSpend:12},{spend:1,sales:10,zeroSpend:0}])
 assert.equal(totals.zeroShare,12/13*100)
 assert.equal(totals.zeroSpend,12)
 assert.equal(totals.acos,130)
 assert.equal(lib.sourceTotals([{spend:0,sales:10,zeroSpend:0}]).zeroShare,null)
})
test('shared terms are limited to selected sources and combined after same-group deduplication',()=>{
 const base={campaignId:'1',adGroupId:'2',campaignName:'same',adGroupName:'same',searchTerm:'Mask',clicks:4,cost:1,sales7d:0}
 const groups=lib.termSources([base,{...base,searchTerm:' mask '},{...base,adGroupId:'3',sales7d:10},
   {...base,adGroupId:'4',cost:100},{...base,searchTerm:'other'}])
 assert.deepEqual(lib.sharedSourceTerms(groups,new Set([1])),[])
 const shared=lib.sharedSourceTerms(groups,new Set([1,2]))
 assert.equal(shared.length,1)
 assert.equal(shared[0].spend,3)
 assert.equal(shared[0].sales,10)
 assert.deepEqual(shared[0].lines.map(r=>r.spend),[2,1])
})
test('mixed performance requires positive spend in the non-selling source',()=>{
 const compare=(spend,sales)=>lib.sharedSourceTerms([
   {ordinal:1,label:'A',items:[{term:'serum',spend:3,sales:5}]},
   {ordinal:2,label:'B',items:[{term:'SERUM',spend,sales}]}
 ],new Set([1,2]))[0].mixed
 assert.equal(compare(1,0),true)
 assert.equal(compare(0,0),false)
 assert.equal(compare(1,1),false)
})
test('exact review requires active wider match, no exact, negative or product identifier',()=>{
 const candidate=(keywordState,term='body lotion',status='达标候选')=>lib.exactReviewCandidate({keywordState,term,status})
 assert(candidate('广泛启用、词组暂停'))
 assert(candidate('词组启用'))
 for(const state of [undefined,'词组暂停','广泛启用、精准暂停','词组启用、精准启用','广泛启用、否定精准启用','广泛启用、活动否定词组启用'])assert(!candidate(state))
 assert(!candidate('词组启用','B012345678'))
 assert(!candidate('词组启用','lotion','观察'))
})
test('negative phrase warnings respect scope and whole words, and prevent exact review',()=>{
 const row={campaignId:'1',adGroupId:'2',campaignName:'A',adGroupName:'B',searchTerm:'Best BODY-lotion samples',clicks:12,cost:2,sales7d:15}
 const index=new Map([['1:2:body lotion',new Set(['否定词组启用'])],['1:*:samples',new Set(['活动否定词组启用'])],
  ['1:2:best body-lotion samples',new Set(['广泛启用'])],['1:2:best',new Set(['否定精准启用'])]])
 const state=(overrides={})=>lib.termSources([{...row,...overrides}],index)[0].items[0].keywordState
 assert.match(state(),/组否定词组疑似覆盖/)
 assert.match(state(),/活动否定词组疑似覆盖/)
 assert.doesNotMatch(state(),/否定精准/)
 assert.equal(state({adGroupId:'3'}),'活动否定词组疑似覆盖')
 assert.equal(state({campaignId:'4'}),undefined)
 assert.equal(state({searchTerm:'body lotions sample'}),undefined)
 assert.equal(state({searchTerm:'body mild lotion'}),undefined)
 assert.equal(state({searchTerm:'body lotion'}),'否定词组启用')
 assert.equal(lib.exactReviewCandidate({term:row.searchTerm,keywordState:state(),status:'达标候选'}),false)
 assert.match(review.reviewHint('达标候选',state()),/覆盖范围/)
})
test('receipt totals round half cents after micro-unit aggregation, consistent with USD display',()=>{
 const rows=[{spend:.005,sales:.005,orders:1,clicks:1},{spend:1,sales:2.67,orders:0,clicks:1}]
 assert.match(lib.selectedTermSummary(rows),/花费 \$1\.01 · 7 天销售 \$2\.68/)
 assert.ok(lib.selectedTermSummary(rows).endsWith('零订单 1 项，花费 $1.00'))
 assert.ok(!lib.selectedTermSummary([{...rows[0],orders:null}]).includes('零订单'))
 assert.equal(lib.termRates({spend:2.01,clicks:2}).cpc,'1.01')
 const item=lib.termInsights([{...row,spend:2.01,clicks:2}]).items[0]
 assert.equal(review.reviewCsv([{...item,status:'观察'}],'test','20','5').split('\r\n')[1].split(',')[16],'"1.01"')
 assert.equal(lib.termAmounts(rows).spend,1.005)
 assert.equal(lib.termAmounts(rows).sales,2.675)
})
test('revision breakdown distinguishes absent terms from zero sales and rounds only after subtraction',()=>{
 const make=(id,items)=>({archive:{accountId:'shop',accountVersion:'1',startDate:'2026-12-01',endDate:'2026-12-07',id},
   source:'API',issues:[],...lib.termInsights(items.map(([customerSearchTerm,spend,attributedSales7d])=>({customerSearchTerm,spend,attributedSales7d,clicks:2})))})
 const base=make('before',[['same',1.01,0],['only old',3.3,6]])
 const now=make('after',[['SAME',1.015,2.675],['only new',1.005,0],['tiny',.005,.000001]])
 const result=lib.compareTermVersions(now,base)
 assert.deepEqual(result.largest,[{term:'SAME',spend:.005,sales:2.675}])
 assert.equal(result.current.zeroSpend,1.005)
 assert.equal(result.baseline.zeroSpend,1.01)
 assert.equal(result.onlyCurrent.spend,1.01)
 assert.equal(result.onlyCurrent.sales,.000001)
 assert.equal(result.onlyBaseline.sales,6)
 assert.equal(result.delta.spend,-2.285)
 assert.equal(result.delta.sales,-3.324999)
 assert.equal(result.delta.zeroSpend,-.005)
 for(const metric of ['orders','clicks']){
   const items=now.items.map(r=>({...r,[metric]:Number.MAX_SAFE_INTEGER}))
   assert.throws(()=>lib.compareTermVersions({...now,items},base),/汇总超限/)
 }
})
test('weekly export matches case-insensitive terms, preserves gaps and protects spreadsheet text',()=>{
 const week=(startDate,endDate,items)=>({startDate,endDate,...lib.termInsights(items)})
 const old=week('2026-12-01','2026-12-07',[{...row,orders:1,spend:1.01},{...row,customerSearchTerm:'=old'}])
 const current=week('2026-12-08','2026-12-14',[{...row,orders:0,customerSearchTerm:'test',attributedSales7d:0,spend:1.005},{...row,customerSearchTerm:'new'}])
 assert.deepEqual(review.weeklyMovers(old.items,current.items).movers.map(x=>x.change),[-0.005])
 const series=Array.from({length:15},(_,i)=>({term:String(i),spend:i,sales:1}))
 assert.deepEqual(review.weeklyMovers(series.map(x=>({...x,spend:7})),series).movers.map(x=>x.change),[7,6,5,4,3,-7,-6,-5,-4,-3])
 const lines=review.weeklyTermCsv('@account',old,current).split('\r\n')
 assert.equal(lines.length,4)
 assert.ok(lines.every(line=>line.split(',').length===24))
 assert.ok(lines[1].includes("'@account"))
 assert.ok(lines[1].includes('"test","两期均有"'))
 assert.equal(lines[1].split(',').slice(-6,-1).join(','),'0,-0.005,-1,-1,""')
 assert.ok(lines[2].includes('"仅本期","","","","",""'))
 const flagged=review.weeklyTermCsv('account',old,week('2026-12-08','2026-12-14',[{...row,spend:2}]))
 assert.equal(flagged.split('花费增加，归因销售额未增').length,2)
 assert.ok(!lines.join('').includes('花费增加，归因销售额未增'))
 assert.ok(lines[3].includes("'=old"))
 assert.ok(lines[3].endsWith(Array(10).fill('""').join(',')))
})

test('weekly spend review separates attribution gaps from efficiency changes',()=>{
 const check=(a,b,c,d)=>review.weeklyMovers([{term:'A',spend:a,sales:b}],[{term:'a',spend:c,sales:d}]).movers[0]
 assert.equal(check(1,0,2,0).review,true)
 assert.equal(check(1,1,2,1).review,true)
 assert.equal(check(1,1,2,0).trend,'本期无归因销售')
 assert.equal(check(1,0,2,1).trend,'本期新增归因销售')
 assert.equal(check(1,1,2,1.5).trend,'ACoS 上升')
 assert.equal(check(1,1,2,1.5).review,false)
 assert.equal(check(0.1,0.3,0.3,0.9).trend,'ACoS 持平')
 assert.equal(check(2,1,1,1).trend,'ACoS 下降')
})
test('operating tasks keep group context and block premature optimization',()=>{
 const groups=[1,2].map(ordinal=>({ordinal,label:'group'+ordinal,items:[{term:'same',clicks:12,spend:10,sales:0,acos:null}]}))
 const run=(mature=true,complete=true)=>lib.operatingTasks(groups,25,10,mature,complete)
 assert.equal(new Set(run().map(r=>r.id)).size,2)
 assert.equal(run(false)[0].action,'检查流量')
 assert.equal(run()[0].action,'核查无销售词')
 Object.assign(groups[0].items[0],{sales:20,acos:50})
 assert.equal(run()[0].gap,5)
 assert.equal(run()[0].action,'复核竞价')
 Object.assign(groups[0].items[0],{sales:100,acos:10,keywordState:'广泛启用'})
 assert.equal(run()[0].action,'复核转精准')
 assert.notEqual(run(true,false)[0].action,'复核转精准')
 groups[0].items[0].keywordState='活动否定词组疑似覆盖'
 assert.equal(run(false)[0].action,'排查否定冲突')
})
test('intraday revisions distinguish conversions, traffic, corrections and absent terms',()=>{
 const a={term:'Red',spend:0.3,sales:1,impressions:3,orders:1,clicks:2}
 const diff=patch=>lib.dayChanges([a],[{...a,...patch}])
 assert.deepEqual(diff({term:'red',spend:.1+.2}),[])
 assert.equal(diff({sales:1.000001})[0].sales,.000001)
 assert.equal(diff({orders:2})[0].reason,'流量不变，转化增加')
 assert.equal(diff({clicks:3})[0].reason,'流量增加')
 assert.equal(diff({sales:0,clicks:3})[0].reason,'指标回调，需核对')
 assert.equal(diff({orders:undefined})[0].reason,'指标不全')
 assert.deepEqual(diff({term:'other'}).map(r=>r.spend),[null,null])
})
test('daily review CSV pins both snapshots, keeps negative numbers and protects formulas',()=>{
 const a={term:'=test',clicks:1,spend:4,sales:2,impressions:3,orders:1}
 const changes=lib.dayChanges([a],[{...a,spend:2}])
 const csv=review.changeCsv('@account','2026-12-24','first','second',changes)
 assert.match(csv,/"'@account"/)
 assert.match(csv,/"'=test"/)
 assert.match(csv,/"first","second"/)
 assert.match(csv,/,-2,/)
 assert.match(csv,/重.*核算/)
 assert.match(review.changeTask(lib.dayChanges([a],[])[0]),/缺项不能按零/)
})
test('product filters count each group term once and require the matching product to be enabled',()=>{
 const products=[{sku:'Example-A',asin:'B000000001',state:'ENABLED'},{sku:'Example-B',asin:'B000000002',state:'PAUSED'}]
 const groups=[{label:'group',ordinal:1,products,items:[{term:'fixture',clicks:12,spend:10,sales:0}]}]
 const tasks=lib.operatingTasks(groups,20,10,true,true)
 const matches=(key,enabled)=>tasks.filter(t=>lib.matchOperatingProduct(t,key,enabled))
 assert.equal(matches(' example ',false).length,1)
 assert.equal(matches('example-b',true).length,0)
 assert.equal(matches('b000000002',false).length,1)
 assert.equal(lib.matchOperatingProduct({},'',true),false)
 assert.equal(lib.matchOperatingProduct({},'',false),true)
})
test('multi-product and no-sale filters use distinct configurations, never infer a missing sale',()=>{
 const a={sku:'A',asin:'AA',state:'ENABLED'},b={sku:'B',asin:'BB',state:'PAUSED'}
 const match=(products,enabled=false,sales=0,spend=1)=>lib.matchOperatingProduct({products,item:{sales,spend}},'aa',enabled,true,true)
 assert.equal(match([a,a]),false)
 assert.equal(match([a,b]),true)
 assert.equal(match([a,b],true),false)
 assert.equal(match([a,b],false,null),false)
 assert.equal(match([a,b],false,0,0),false)
 assert.equal(match([a,b],false,1),false)
 assert.equal(match(undefined),false)
})
test('chronology warnings preserve selected minus base and suppress reversed conversion advice',()=>{
 const before={term:'fixture',clicks:1,impressions:3,spend:2,sales:0,orders:0}
 const [row]=lib.dayChanges([before],[{...before,sales:6,orders:1}])
 const first='2026-01-01T00:00:00Z',last='2026-01-01T01:00:00Z'
 assert.match(review.changeTask(row,{baseAt:first,selectedAt:last}),/复核补记转化/)
 for(const baseAt of [first,last]){
   const csv=review.changeCsv('test','day','a','b',[row],{baseAt,selectedAt:first})
   assert.match(csv,/,6,"所选版减基准版"/)
   assert.match(csv,/勿据此判断趋势/)
   assert.doesNotMatch(csv,/复核补记转化/)
 }
})
test('stock, state and query must match one product and absent evidence never means zero',()=>{
 const products=[{sku:'A',asin:'one',state:'ENABLED'},{sku:'B',asin:'two',state:'PAUSED'}]
 const stock=new Map([[JSON.stringify(['B','two']),'可售 0 件 · 同步 fixture']])
 const matches=(query,enabled,status)=>lib.matchOperatingProduct({products},query,enabled,false,false,status,stock)
 assert.equal(matches('A',false,'零库存'),false)
 assert.equal(matches('',true,'零库存'),false)
 assert.equal(matches('B',false,'零库存'),true)
 assert.equal(matches('A',true,'未核实'),true)
 assert.equal(lib.matchOperatingProduct({},'',false,false,false,'未核实'),true)
})
test('missing configuration, empty groups, identity and snapshot gaps remain distinct',()=>{
 const products=[{sku:'A',asin:'one',state:'ENABLED'},{sku:'B',asin:'two',state:'PAUSED'}]
 const stock=new Map()
 const match=(items,reason,key='')=>lib.matchOperatingProduct({products:items},key,false,false,false,reason,stock)
 assert.equal(match(undefined,'推广商品未核验'),true)
 assert.equal(match([],'推广商品未核验'),false)
 assert.equal(match([],'未找到推广商品'),true)
 assert.equal(match(undefined,'未找到推广商品'),false)
 assert.equal(match(undefined,'未找到推广商品','A'),false)
 stock.set(JSON.stringify(['A','one']),'无同店快照')
 for(const [label,reason] of [['标识不完整','商品标识待核对'],['ASIN 未核实','商品标识待核对'],['快照异常','快照过期或异常'],['快照超过 24 小时','快照过期或异常']]){
   stock.set(JSON.stringify(['B','two']),label)
   assert.equal(match(products,reason,'B'),true)
   assert.equal(match(products,reason,'A'),false)
   assert.equal(match(products,'缺同店快照','A'),true)
   assert.equal(match(products,'零库存'),false)
 }
})
test('one group with several stock gaps contributes its report spend once, ignoring paused products',()=>{
 const product=(sku,state='ENABLED')=>({sku,asin:'ASIN',state})
 const stock=new Map(['可售 0 件','快照异常','无同店快照'].map((v,i)=>[JSON.stringify([String(i),'ASIN']),v]))
 const group={products:[product('0'),product('0'),product('1'),product('2','PAUSED')],items:[{spend:4},{spend:8}]}
 const sources=[group,{items:[{spend:2}]},{products:[],items:[{spend:5}]}]
 const r=lib.operatingGaps(sources,stock)
 assert.equal(r.count,3)
 assert.equal(r.spend,19)
 assert.deepEqual(r.gaps.filter(x=>x.enabled).map(x=>[x.reason,x.spend]),[['零库存',12],['快照过期或异常',12]])
 assert.equal(lib.operatingGaps(sources).spend,7)
 const match=products=>lib.matchOperatingProduct({products},'',false,false,false,'启用商品库存待核查',stock)
 assert.equal(match(group.products),true)
 assert.equal(match([product('0','PAUSED')]),false)
 assert.equal(match([]),false)
 stock.set(JSON.stringify(['0','ASIN']),'可售 10 件')
 assert.equal(match([product('0')]),false)
})
test('stock evidence is restricted to matching products, deduplicated and never credited to a sale',()=>{
 const a={sku:'first',asin:'A',state:'ENABLED'},b={sku:'second',asin:'B',state:'PAUSED'}
 const group={products:[a,a,b]}
 const stock=new Map([['["first","A"]','可售 0 件'],['["second","B"]','可售 0 件']])
 assert.equal(lib.stockMatches(group,'',false,'启用商品库存待核查',stock),'启用 · first · A · 可售 0 件')
 assert.equal(lib.stockMatches(group,'second',false,'零库存',stock),'暂停 · second · B · 可售 0 件')
 assert.equal(lib.stockMatches(group,'second',true,'零库存',stock),'')
 assert.equal(lib.stockMatches(group,'',false,'零库存',undefined),'')
})
test('multi-product spend counts filtered terms once and preserves matching terms across groups',()=>{
 const a={sku:'a',asin:'1'},b={sku:'b',asin:'2'}
 const groups=[[a,b,b],[a,a],[a,b]].map((products,i)=>({ordinal:i+1,label:'same',products,
   items:[{term:'same',spend:3,clicks:4,sales:0},{term:'excluded',spend:10,clicks:2,sales:1}]}))
 const rows=lib.operatingTasks(groups,25,10,true,true).filter(t=>t.item.term==='same')
 assert.deepEqual(lib.operatingExposure([...rows,...rows]),{groups:3,multiple:2,spend:6})
 assert.deepEqual(lib.operatingExposure(rows.filter(t=>t.ordinal===2)),{groups:1,multiple:0,spend:0})
})

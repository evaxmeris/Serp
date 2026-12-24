const test=require('node:test'),assert=require('node:assert/strict'),ts=require('typescript')
const lib={}
new Function('exports',ts.transpileModule(require('fs').readFileSync('src/lib/ads/campaign-budget.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText)(lib)
const row={name:'same',parentState:'上级启用',state:'启用',daily:true,budget:1.05}
test('independent cent rounding, same names and partial selection',()=>{
 const second={...row},rows=[row,second,{...row,state:'暂停'},{...row,daily:false},{...row,budget:null}]
 const plan=lib.previewBudgets(rows,new Set(rows),'10')
 assert.equal(plan.before,210)
 assert.equal(plan.after,232)
 assert.equal(plan.proposals.size,2)
 assert.equal(lib.previewBudgets(rows,new Set([second]),'-10').after,200)
})
test('reject invalid percentage, unsafe totals and zero budget',()=>{
 for(const change of ['','1e2','-100','-99.99','0.001','1000','NaN'])assert.equal(lib.previewBudgets([row],new Set([row]),change),null)
 for(const budget of [0,-1,.004,Infinity,NaN])assert.equal(lib.budgetCents({...row,budget}),null)
})
test('cap includes unselected enabled activities and excludes missing or repeated IDs from export',()=>{
 const a={...row,campaignId:'1'},b={...row,campaignId:'2'}
 const run=(rows,cap)=>lib.budgetReview(rows,new Set([rows[0]]),'10',cap)
 assert.equal(run([a,b],'2.20').over,1)
 assert.equal(run([a,b],'2.21').over,0)
 assert.equal(run([a,{...a}],'9'),null)
 assert.equal(run([row],'9'),null)
 assert.equal(lib.budgetReview([a],new Set([a]),'10','9',[a,{...a,state:'暂停'}]),null)
 assert.equal(run([a],'1e3'),null)
})
test('compare fresh snapshots by ID only and never imply a write',()=>{
 const base={...row,campaignId:'1',budget:10}
 const sheet={at:'2026-01-01T00:00:00Z',review:lib.budgetReview([base],new Set([base]),'10','15')}
 const next=rows=>lib.reconcileBudgets(sheet,rows,'2026-01-01T00:00:01Z')[0]
 assert.equal(lib.reconcileBudgets(sheet,[base],sheet.at),null)
 assert.equal(lib.reconcileBudgets(sheet,[base],'invalid'),null)
 assert.equal(next([base]).status,'仍为原预算')
 const renamed=next([{...base,name:'renamed',budget:11}])
 assert.equal(renamed.status,'与试算一致')
 assert.equal(renamed.needsReview,true)
 assert.equal(renamed.currentName,'renamed')
 assert.equal(next([base,base]).currentName,null)
 assert.equal(next([{...base,state:'暂停'}]).currentState,'暂停')
 assert.equal(next([{...base,budget:12}]).status,'金额有差异')
 assert.equal(next([{...base,state:'暂停'}]).status,'已暂停')
 assert.equal(next([{...base,daily:false}]).actual,null)
 for(const rows of [[],[base,base],[{...base,campaignId:'2'}]])assert.equal(next(rows).status,'未唯一匹配')
})
test('difference uses signed integer cents and unknown readings stay in review',()=>{
 const a={...row,campaignId:'8',budget:20}
 const sheet={at:'2026-01-01',review:lib.budgetReview([a],new Set([a]),'-10','20')}
 for(const [budget,delta] of [[18,0],[17.99,-1],[20,200],[null,null]]){
   const [result]=lib.reconcileBudgets(sheet,[{...a,budget}],'2026-01-02')
   assert.equal(result.difference,delta)
   assert.equal(result.needsReview,delta!==0)
 }
})
test('keyword trial rounds cents, excludes missing, inactive, unknown and over-limit bids',()=>{
 const k={parentState:'上级启用',state:'启用',match:'广泛',bid:1.05}
 const trial=(percent,cap,patch)=>lib.keywordTrial({...k,...patch},percent,cap)
 assert.equal(trial('10','1.16').cents,116)
 assert.equal(trial('10','1.15').reason,'超出竞价上限')
 assert.equal(trial('-10','1').cents,95)
 for(const row of [{bid:null},{bid:0},{bid:1.001},{state:'暂停'},{match:'未知'}])
   assert.equal(trial('15','2',row).cents,null)
 for(const p of ['','1e2','-100','-99.99','0.001','1000'])assert.equal(trial(p,'2').cents,null)
 for(const cap of ['','0','1e2','-5'])assert.equal(trial('10',cap).cents,null)
})
test('keyword readback requires fresh, complete identity and active explicit bid',()=>{
 const k={id:'1',campaign:'2',group:'3',text:'same',match:'精准',parentState:'上级启用',state:'启用',bid:1}
 const sheet={at:'2026-01-01',lines:[{...k,expected:120}]}
 const run=(rows,at='2026-01-02')=>lib.reconcileKeywords(sheet,rows,at)
 assert.equal(run([k],sheet.at),null)
 assert.equal(run([k,k]),null)
 assert.equal(run([k])[0].difference,-20)
 assert.equal(run([{...k,bid:1.20}])[0].difference,0)
 assert.equal(run([{...k,bid:1.25}])[0].difference,5)
 for(const patch of [{id:'4'},{group:'4'},{campaign:'4'},{text:'different'},{state:'暂停'},{match:'广泛'},{bid:null}])
   assert.equal(run([{...k,...patch}])[0].actual,null)
})
test('target bid trial excludes inactive, unclassified, missing and above-limit bids',()=>{
 const run=(patch={},label='指定商品',limit='1.16')=>lib.targetTrial({parentState:'上级启用',state:'启用',kind:'手动',bid:1.05,...patch},label,'10',limit)
 assert.equal(run().cents,116)
 assert.equal(run({kind:'自动'},'紧密匹配').cents,116)
 assert.equal(run({},'其他条件').cents,null)
 assert.equal(run({},'指定商品','1.15').reason,'超出竞价上限')
 for(const patch of [{kind:'未知'},{state:'暂停'},{bid:null},{bid:1.001}])assert.equal(run(patch).cents,null)
})
test('target reconciliation excludes reparented, changed, missing, stale and duplicate targets',()=>{
 const row={id:'1',campaign:'2',group:'3',kind:'手动',expression:'ASIN_SAME_AS = DEMO',parentState:'上级启用',state:'启用',bid:1}
 const sheet={at:'2026-01-01',lines:[{...row,expected:110}]}
 const run=(rows,at='2026-01-02')=>lib.reconcileTargets(sheet,rows,at)
 assert.equal(run([row],sheet.at),null)
 assert.equal(run([row,row]),null)
 assert.equal(run([row])[0].difference,-10)
 assert.equal(run([{...row,bid:1.10}])[0].difference,0)
 for(const patch of [{campaign:'7'},{group:'9'},{expression:'new'},{state:'暂停'},{kind:'自动'},{bid:null},{id:'4'}])
   assert.equal(run([{...row,...patch}])[0].actual,null)
})
test('parent pauses suppress both proposals and stale apparent matches',()=>{
 const row={id:'1',campaign:'2',group:'3',match:'精准',kind:'手动',expression:'TEST',text:'sample',state:'启用',parentState:'上级启用',bid:1}
 const sheet={at:'2026-01-01',lines:[{...row,expected:110}]}
 for(const parentState of ['活动暂停','广告组暂停','上级状态未知']){
   const current={...row,parentState,bid:1.1}
   assert.equal(lib.keywordTrial(current,'10','3').reason,parentState)
   assert.equal(lib.targetTrial(current,'指定商品','10','3').reason,parentState)
   for(const check of [lib.reconcileKeywords,lib.reconcileTargets]){
     const [result]=check(sheet,[current],'2026-01-02')
     assert.equal(result.status,parentState)
     assert.equal(result.currentParentState,parentState)
     assert.equal(result.currentState,'启用')
     const [moved]=check(sheet,[{...current,group:'other'}],'2026-01-02')
     assert.equal(moved.currentParentState,null)
     assert.equal(moved.currentState,null)
     assert.equal(result.actual,null)
   }
 }
})
test('budget subtotal excludes missing amounts on both sides and avoids false zeros',()=>{
 const missing={amount:500,actual:null}
 assert.deepEqual(lib.budgetSubtotal([missing,{amount:150,actual:130},{amount:70,actual:80}]),
   {count:2,excluded:1,overflow:false,totals:{expected:220,current:210,delta:-10}})
 for(const items of [[],[missing]])assert.equal(lib.budgetSubtotal(items).totals,null)
 const large=lib.budgetSubtotal([{amount:1,actual:Number.MAX_SAFE_INTEGER},{amount:1,actual:1}])
 assert.equal(large.overflow,true)
 assert.equal(large.totals,null)
})
test('only uniquely matched active daily campaigns enter the compared subtotal',()=>{
 const rows=['1','2','3','4','5'].map(campaignId=>({...row,campaignId,budget:10}))
 const sheet={at:'2026-01-01',review:lib.budgetReview(rows,new Set(rows),'-10','50')}
 const [a,b,c,d]=rows
 const results=lib.reconcileBudgets(sheet,[a,b,b,{...c,state:'暂停'},{...d,daily:false}],'2026-01-02')
 assert.deepEqual(lib.budgetSubtotal(results),{count:1,excluded:4,overflow:false,totals:{expected:900,current:1000,delta:100}})
})

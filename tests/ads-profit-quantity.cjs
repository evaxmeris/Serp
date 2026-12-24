const test=require('node:test'),assert=require('node:assert/strict')
const ts=require('typescript'),lib={}
new Function('exports',ts.transpileModule(require('fs').readFileSync('src/lib/ads/profit-coverage.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText)(lib)
const line=(quantity,calculationId='first',sku='a')=>({sku,quantity,calculationId})
test('split rows are summed only within one calculation and missing lines are counted separately',()=>{
 const r=lib.reviewQuantities([line(2),line(1),line(1,'','b')],[line(2),line(1),line(3,'second'),line(1,'second','b')])
 assert.deepEqual(r.counts,{matched:3,missing:1,different:0,unknown:0})
 assert.equal(r.states.get('first').get('b'),'missing')
})
test('excess rows in one batch cannot offset a shortage in a different batch',()=>{
 const r=lib.reviewQuantities([line(2)],[line(3),line(1,'second')])
 assert.equal(r.counts.different,2)
 assert.equal(lib.reviewQuantities([line(1)],[line(1),line(1)]).counts.different,1)
})
test('invalid, absent, overflow and unidentified quantities cannot match',()=>{
 for(const q of [0,-1,1.2,'1',null,undefined,Number.MAX_SAFE_INTEGER]){
   assert.equal(lib.reviewQuantities([line(1)],[line(q),line(1)]).counts.unknown,1)
   assert.equal(lib.reviewQuantities([line(q),line(1)],[line(1)]).counts.unknown,1)
 }
 assert.equal(lib.reviewQuantities([], [line(1)]).counts.unknown,1)
 assert.equal(lib.reviewQuantities([line(1)],[line(1),line(1,'first',null)]).counts.matched,0)
 assert.equal(lib.reviewQuantities([line(1)],[]).counts.missing,0)
})
test('only actual repeated SKUs across batches count once, regardless of split rows and unknown SKUs',()=>{
 const items=[line(2),line(1,'first','b')]
 const rows=[line(1),line(1),line(1,'second','b')]
 assert.deepEqual([...lib.reviewQuantities(items,rows).repeated],[])
 rows.push(line(2,'third'),line(2,'fourth'),line(1,'third',null),line(1,'fourth',null))
 assert.deepEqual([...lib.reviewQuantities(items,rows).repeated],['a'])
})
test('decimal fee evidence distinguishes commission basis without combining batches',()=>{
 const {Decimal}=require('@prisma/client').Prisma
 const check=(base,commission,lines)=>lib.compareBatchFees(...[base,commission].map(v=>v===null?null:new Decimal(v)),lines.map(v=>v===null?null:new Decimal(v)))
 assert.equal(check(.3,.1,[.1,.2]),'platformOnly')
 assert.equal(check(.2,.1,[.1,.2]),'withCommission')
 assert.equal(check(0,0,[0]),'both')
 assert.equal(check(.2,.1,[.31]),'neither')
 for(const args of [[null,0,[0]],[1,null,[1]],[1,0,[]],[1,0,[1,null]],[1,-1,[0]],[1,0,[.001,.999]],[1,0,[2,-1]]])
   assert.equal(check(...args),'excluded')
})
test('ad allocation sums exact split amounts without treating missing or reversed charges as zero',()=>{
 const {Decimal}=require('@prisma/client').Prisma
 const sum=values=>lib.adFeeSum(values.map(v=>v===null?null:new Decimal(v)))
 assert.ok(sum([.1,.2]).equals(.3))
 assert.ok(sum([0]).isZero())
 for(const values of [[],[0,null],[.5,-.1],[.011],[NaN]])assert.equal(sum(values),null)
})
test('allocation separates incomplete, non-USD, reversal, zero and positive rows',()=>{
 const {Decimal}=require('@prisma/client').Prisma
 const line=(v,currency='USD')=>({currency,adFee:v===null?null:new Decimal(v)})
 const check=(...rows)=>lib.allocationStatus('USD',rows)
 assert.equal(check(line(0),line(.02)),'positive')
 assert.equal(check(line(0),line(0)),'zero')
 assert.equal(check(line(.2),line(null)),'missing')
 assert.equal(lib.allocationStatus('EUR',[line(.1)]),'review')
 for(const rows of [[],[line(.1),line(-.1)],[line(0,'CAD')],[line(.001)]])assert.equal(check(...rows),'review')
})
test('only valid profit SKUs outside an identified order are flagged once per batch',()=>{
 const extra=line(1,'first','b')
 const check=(items,rows)=>lib.reviewQuantities(items,rows).unexpected
 assert.equal(check([line(1)],[extra,extra]),1)
 assert.equal(check([line(1)],[extra,line(2,'next','b')]),2)
 assert.equal(check([line(1),null],[extra]),0)
 assert.equal(check([line(1)],[extra,line(1,'first',null)]),0)
 assert.equal(check([line(1)],[line(0,'first','b')]),0)
})
test('split allocation reports one reason independent of row order and excludes the entire order',()=>{
 const {Decimal}=require('@prisma/client').Prisma
 const usd=value=>({currency:'USD',adFee:value===null?null:new Decimal(value)})
 for(const [reason,rows] of [
   ['negative',[usd(-1),usd(1),usd(null)]],
   ['invalid',[usd(-1),usd(.001),usd(null)]],
   ['currency',[usd(-1),usd(NaN),{...usd(null),currency:'CAD'}]]]){
   for(const lines of [rows,[...rows].reverse()])assert.deepEqual(lib.reviewAllocation('USD',lines),{status:'review',reason,amount:null})
 }
})
test('ASIN matching requires complete evidence and counts a conflict ahead of unknown lines',()=>{
 const stock=new Map([['A','B000000001'],['B',null]])
 const ok={sku:'A',platformProductId:'B000000001'}
 const conflict={...ok,platformProductId:'B000000002'}
 const missing={...ok,sku:'B'}
 assert.equal(lib.orderAsinStatus([ok,ok],stock),'matched')
 for(const rows of [[ok,missing],[missing,ok],[null],[{...ok,sku:'a'}],[{...ok,platformProductId:'?'}],[],null])
   assert.equal(lib.orderAsinStatus(rows,stock),'unknown')
 for(const rows of [[missing,conflict],[conflict,missing],[ok,conflict]])
   assert.equal(lib.orderAsinStatus(rows,stock),'different')
})
test('ASIN gaps have stable precedence and an unverified snapshot cannot imply zero stock',()=>{
 const stock=new Map([['A',null],['B','B000000001']])
 const item=sku=>({sku,platformProductId:'B000000002'})
 const check=items=>lib.orderAsinReview(items,stock)
 assert.equal(check([item('A')]),'invalidStock')
 assert.equal(check([item('X')]),'noStock')
 assert.equal(check([item('A'),item('X')]),'noStock')
 for(const items of [[null,item('X')],[item('X'),null]]){
   assert.equal(check(items),'order')
   assert.equal(check([...items,item('B')]),'different')
 }
})
test('order revenue compares split totals exactly without treating missing evidence as zero',()=>{
 const {Decimal}=require('@prisma/client').Prisma
 const check=(v,rows)=>lib.compareRevenue(v===null?null:new Decimal(v),rows.map(x=>new Decimal(x)))
 assert.equal(check(.3,[.1,.2]),'equal')
 assert.equal(check(.31,[.1,.2]),'different')
 assert.equal(check(0,[0]),'equal')
 for(const pair of [[null,[0]],[0,[]],[0,[-1,1]],[1,[.001,.999]],[Infinity,[1]]])
   assert.equal(check(...pair),'excluded')
})
test('non-finite and fractional-cent charges never inflate positive or reversal counts',()=>{
 const {Decimal}=require('@prisma/client').Prisma
 for(const value of [NaN,Infinity,-Infinity,.001,-.001])
   assert.equal(lib.adLineState(new Decimal(value)),'invalid')
 assert.equal(lib.adLineState(null),'missing')
 for(const [value,state] of [[-.01,'negative'],[0,'zero'],[.01,'positive']])
   assert.equal(lib.adLineState(new Decimal(value)),state)
})

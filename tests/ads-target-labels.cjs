const test=require('node:test'),assert=require('node:assert/strict'),ts=require('typescript')
const lib={}
new Function('exports',ts.transpileModule(require('fs').readFileSync('src/lib/ads/target-labels.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText)(lib)
test('one target per primary condition; preserve unknown status in total only',()=>{
 const result=lib.targetSummary([{expression:'ASIN_CATEGORY_SAME_AS = 9 · ASIN_BRAND_SAME_AS = 1',state:'启用'},
 {expression:'ASIN_CATEGORY_SAME_AS = 8',state:'暂停'},{expression:'__proto__',state:'未知'}])
 assert.deepEqual(result,[['商品类目',{total:2,enabled:1,paused:1}],['其他条件',{total:1,enabled:0,paused:0}]])
 assert.equal(lib.targetLabel('ASIN_EXPANDED_FROM = TEST'),'扩展商品')
 assert.equal(lib.targetLabel('KEYWORD_GROUP_SAME_AS = TEST'),'关键词组')
})

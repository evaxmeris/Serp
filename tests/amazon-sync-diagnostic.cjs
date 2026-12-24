const test=require('node:test'),assert=require('node:assert/strict')
const ts=require('typescript'),lib={}
new Function('exports',ts.transpileModule(require('fs').readFileSync('src/lib/sync/sync-diagnostic.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText)(lib)
test('Amazon diagnostics retain only a fixed category across repeated handling',()=>{
  for(const [text,expected] of [['SP-API GET HTTP 401','授权'],['HTTP 503','平台接口'],['限流','请求受限'],
    ['ETIMEDOUT','网络异常'],['FBA 分页游标异常','分页异常'],['unrecognized','同步未完成']]){
    const message=lib.syncDiagnostic('amazon',Error(text+' private-fixture-marker'))
    assert.ok(message.includes(expected))
    assert.ok(!message.includes('private-fixture-marker'))
    assert.equal(lib.syncDiagnostic('amazon',Error(message)),message)
  }
  assert.equal(lib.syncDiagnostic('shopify',Error('unchanged')),'unchanged')
})

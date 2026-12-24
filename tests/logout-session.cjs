const test=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),ts=require('typescript')
const source=ts.transpileModule(fs.readFileSync('src/app/api/auth/logout/route.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText
test('logout expires the browser cookie even when identity, logout or audit fails',async()=>{
 for(const fail of ['identity','logout','audit',null]){
  const calls=[],out={}
  const step=async name=>{calls.push(name);if(name===fail)throw Error('fixture')}
  const services={
   '@/lib/auth-unified':{getUserFromRequest:async()=>{await step('identity');return {id:'fixture'}}},
   '@/lib/auth':{logout:()=>step('logout')},
   '@/lib/prisma':{prisma:{auditLog:{create:()=>step('audit')}}}
  }
  new Function('exports','require',source)(out,n=>services[n]??require(n))
  const res=await out.POST(new Request('http://localhost:3001/api/auth/logout',{method:'POST'}))
  assert.equal(res.status,fail?500:200)
  assert.equal(res.cookies.get('auth-token').value,'')
  assert.match(res.headers.get('set-cookie'),/Max-Age=0/i)
  assert.equal((await res.json()).success===true,!fail)
  if(!fail)assert.deepEqual(calls,['identity','logout','audit'])
 }
})

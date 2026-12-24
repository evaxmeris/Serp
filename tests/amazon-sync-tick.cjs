const {test}=require('node:test'),assert=require('node:assert/strict')
const ts=require('typescript'),fs=require('fs'),crypto=require('crypto')
const token=crypto.randomBytes(32).toString('hex')
function route(calls){
 const out={}
 const src=ts.transpileModule(fs.readFileSync('src/app/api/sync/tick/route.ts','utf8'),{compilerOptions:{module:1,target:9,esModuleInterop:true}}).outputText
 const deps={
   '@/lib/prisma':{},'@/lib/auth-unified':{getUserFromRequest:async()=>null},
   '@/lib/api-response':{successResponse:data=>Response.json(data),errorResponse:(msg,code,status)=>new Response(code,{status})},
   '@/lib/sync':{runDueSyncJobs:async(limit,scope)=>{
     calls.push(scope)
     return {claimed:1,outcomes:[{status:'success',itemsFound:2,itemsSynced:2,errors:['hidden'],jobId:'private'}]}
   }}
 }
 new Function('exports','require','process',src)(out,n=>deps[n]??require(n),{env:{SYNC_US_ORDERS_TOKEN:token}})
 return (body,key=token)=>out.POST(new Request('http://localhost/api/sync/tick',{method:'POST',headers:{'x-sync-token':key},body}))
}
test('US scheduler credential cannot run a global tick or read job details',async()=>{
 const calls=[],post=route(calls)
 const body=JSON.stringify({scope:'amazon-us-orders'})
 assert.equal((await post(body,'bad')).status,401)
 for(const raw of ['', '{}','null','{','{"scope":"all"}'])assert.ok([400,403].includes((await post(raw)).status))
 assert.deepEqual(calls,[])
 assert.deepEqual(await (await post(body)).json(),{claimed:1,outcomes:[{status:'success',itemsFound:2,itemsSynced:2}]})
 assert.deepEqual(calls,[true])
})

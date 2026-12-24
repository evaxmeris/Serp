const assert=require('node:assert/strict')
const ts=require('typescript')
const {NextRequest}=require('next/server')
const js=ts.transpileModule(require('fs').readFileSync('src/app/api/v1/ads/oauth/route.ts','utf8'),{
 compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
const market={code:'US',marketplaceId:'ATVPDKIKX0DER'}
let writes=0,calls=0,admin=true
const deps={
 '@/lib/prisma':{prisma:{adMarketplace:{findMany:async()=>[market],findFirst:async()=>market},adAccount:{findFirst:async()=>null}}},
 '@/lib/permissions':{hasPermission:async()=>true},'@/lib/auth-unified':{getUserFromRequest:async()=>({id:'test'})},
 '@/lib/ads/bid-market':{currentAdsAdmin:async()=>admin},
 '@/lib/crypto-utils':{encrypt:x=>x,decrypt:x=>x},
 '../accounts/route':{POST:async req=>{
 const data=await req.json()
 assert.equal(data.refreshToken,'mock-refresh')
 assert.equal(data.externalId,'9007199254740993')
 writes++
 return Response.json({ok:true})}},
 '../accounts/[id]/route':{}
}
async function mock(url,opts){
 calls++
 if(url==='https://api.amazon.com/auth/o2/token'){
 assert.equal(opts.body.get('redirect_uri'),'https://www.amazon.com/')
 assert.equal(opts.body.get('code'),'demo')
 return Response.json({access_token:'mock-access',refresh_token:'mock-refresh'})
 }
 assert.equal(url,'https://advertising-api.amazon.com/v2/profiles')
 return new Response('[{"profileId":9007199254740993,"countryCode":"US","accountInfo":{"marketplaceStringId":"ATVPDKIKX0DER"}}]')
}
const handlers={}
const reload=()=>new Function('exports','require','fetch','process',js)(handlers,k=>deps[k]??require(k),mock,{env:{NODE_ENV:'development',ENCRYPTION_KEY:'1'.repeat(64)}})
reload()
async function run(){
 let ticket
 async function post(action,data,status,session='a'){
 const r=await handlers.POST(new NextRequest('http://localhost:3001/api/v1/ads/oauth',{method:'POST',headers:{
 host:'localhost:3001',origin:'http://localhost:3001',cookie:'auth-token='+session,'content-type':'application/json'},body:JSON.stringify({action,ticket,...data})}))
 assert.equal(r.status,status)
 const text=await r.text()
 assert.doesNotMatch(text,/mock-refresh|mock-access|mock-secret/)
 return JSON.parse(text)
 }
 const start=await post('start',{clientId:'sample',clientSecret:'mock-secret'},200)
 ticket=start.ticket
 assert(start.expires>Date.now())
 reload()
 const url='https://www.amazon.com/?code=demo&state='+new URL(start.url).searchParams.get('state')
 assert.match((await post('exchange',{url:start.url},400)).message,/unknown scope/)
 assert.match((await post('exchange',{url},410,'b')).message,/会话已更换/)
 await post('exchange',{url:url+'x'},400)
 assert.equal(calls,0)
 const result=await post('exchange',{url},200)
 reload()
 assert.equal(result.profiles[0].id,'9007199254740993')
 await post('exchange',{url},400)
 assert.equal(calls,2)
 await post('save',{name:'test',profileId:'1'},400)
 const data={name:'test',profileId:result.profiles[0].id}
 admin=false
 await post('save',data,403)
 admin=true
 assert.equal(writes,0)
 await post('save',data,200)
 await post('save',data,410)
 assert.equal(writes,1)
 ticket=undefined
 const retry=await post('start',{clientId:'sample',clientSecret:'mock-secret'},200)
 ticket=retry.ticket
 await post('exchange',{url:'https://www.amazon.com/?code=demo&state='+new URL(retry.url).searchParams.get('state')},200)
 const account={id:'old',name:'old name',externalId:null,isActive:true,updatedAt:new Date()}
 deps['@/lib/prisma'].prisma.adAccount.findFirst=async()=>account
 let updates=0
 deps['../accounts/[id]/route'].PUT=async(req,ctx)=>{
   assert.equal((await ctx.params).id,'old')
   const saved=await req.json()
   assert.equal(saved.name,account.name)
   assert.equal(saved.expectedUpdatedAt,account.updatedAt.toISOString())
   updates++
   return Response.json({ok:true})
 }
 const {binding}=await post('save',data,409)
 const confirm={...data,bindId:binding.id,version:binding.version}
 await post('save',{...confirm,version:'stale'},409)
 account.externalId='other'
 await post('save',confirm,409)
 account.externalId=null
 assert.equal(updates,0)
 await post('save',confirm,200)
 assert.equal(updates,1)
 assert.equal(writes,1)
 console.log('PASS explicit binding to existing account')
 console.log('PASS mocked authorization, session, state, profile, revocation, explicit save and replay checks')
}
run().catch(e=>{console.error(e);process.exitCode=1})

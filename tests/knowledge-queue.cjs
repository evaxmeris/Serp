// 用合成数据模拟本机知识服务，核对 ERP 的身份传递和返回字段白名单。
const assert=require('node:assert/strict'),test=require('node:test')
const ts=require('typescript'),fs=require('node:fs'),{EventEmitter}=require('node:events')
const {NextRequest}=require('next/server')
function load(path,substitutes={}){
  const out={}
  const source=ts.transpileModule(fs.readFileSync(path,'utf8'),{compilerOptions:{module:1,target:9}}).outputText
  new Function('exports','require',source)(out,n=>substitutes[n]??require(n))
  return out
}
const contract=load('src/lib/knowledge-queue.ts')
const card={card_id:'a'.repeat(64),topic:'fixture',status:'inbox',version:1}
const data={available:true,inbox:1,pending:0,more:false,items:[card]}
test('reject unrequested fields, stale counts and duplicate cards',()=>{
 for(const invalid of [{...data,items:[{...card,topic:'/private/file'}]},{...data,items:[{...card,summary:'private'}]},{...data,more:true},
   {...data,items:[card,card],inbox:2},{...data,available:false},{...data,pending:1}]){
   assert.equal(contract.queueResponse.safeParse(invalid).success,false)
 }
 assert.equal(contract.queueResponse.safeParse(data).success,true)
})
test('queue binds ERP session, rejects impersonation and rechecks authorization',async()=>{
 let allowed=true,withdraw=false,result=data,sent,actor='staff',expire=false
 const route=load('src/app/api/v1/knowledge/route.ts',{
  '@/lib/knowledge-queue':contract,
  '@/lib/knowledge-portal-session':load('src/lib/knowledge-portal-session.ts'),
  '@/lib/auth-unified':{getUserFromRequest:async()=>actor?{id:actor}:null},
  '@/lib/prisma':{prisma:{userRole:{findFirst:async()=>allowed?{id:'staff'}:null}}},
  'node:http':{request:(_,cb)=>{
    const req=new EventEmitter()
    req.setTimeout=()=>{}
    req.end=payload=>{
      sent=JSON.parse(payload)
      const res=Object.assign(new EventEmitter(),{statusCode:200,setEncoding(){}})
      cb(res)
      if(withdraw)allowed=false
      if(expire)actor=null
      res.emit('data',JSON.stringify(result));res.emit('end')
    }
    return req
  }}
 })
 const post=(extra={},headers={})=>route.POST(new NextRequest('http://localhost/api/v1/knowledge',{
   method:'POST',headers:{cookie:'auth-token=fixture-session',...headers},body:JSON.stringify({action:'queue',...extra})}))
 assert.equal((await post({actor:'other'})).status,400)
 assert.equal((await post({company:'other'})).status,400)
 assert.equal((await post({}, {authorization:'Bearer fixture'})).status,401)
 for(const cookie of ['auth-token=first; auth-token=second','auth-token=fixture%2Dsession']){
   assert.equal((await post({},{cookie})).status,401)
 }
 assert.equal(sent,undefined)
 expire=true
 const expired=await post()
 assert.equal(expired.status,403)
 assert.deepEqual(await expired.json(),{})
 actor='staff';expire=false
 const response=await post()
 assert.equal(response.headers.get('cache-control'),'private, no-store')
 assert.deepEqual(await response.json(),data)
 assert.equal(sent.actor,'staff')
 assert.equal(sent.previewHints,true)
 assert.equal(sent.paginate,true)
 const cursor='c'.repeat(64)
 assert.equal((await post({cursor:'bad'})).status,400)
 assert.deepEqual(await (await post({cursor})).json(),{available:false})
 result={...data,inbox:26,offset:25}
 assert.deepEqual(await (await post({cursor})).json(),result)
 assert.equal(sent.cursor,cursor)
 assert.deepEqual(await (await post()).json(),{available:false})
 for(const extra of [{offset:24},{nextCursor:cursor},{inbox:25},{more:true}]){
   assert.equal(contract.queueResponse.safeParse({...result,...extra}).success,false)
 }
 result={...data,items:[{...card,previewHint:'eligible'}]}
 assert.equal((await post()).status,503)
 result={...data,inbox:0,pending:1,items:[{...card,status:'pending_review',previewHint:'size_limit'}]}
 assert.deepEqual(await (await post()).json(),result)
 result.items[0].previewHint='/private/file'
 assert.equal((await post()).status,503)
 assert.match(sent.sessionRef,/^[0-9a-f]{64}$/)
 assert.doesNotMatch(JSON.stringify(sent),/fixture-session/)
 const excerpt={action:'reviewExcerpt',card_id:card.card_id,version:1,index:0}
 const origin={origin:'http://localhost','content-type':'application/json'}
 const cards=[{index:1,card_id:card.card_id,version:1}]
 const pre={action:'reviewPreflight',target:'verified',cards}
 assert.equal((await post(pre)).status,403)
 for(const change of [{actor:'peer'},{target:'publish'},{cards:[]},{cards:[...cards,...cards]},{cards:[{...cards[0],index:25}]}])
   assert.equal((await post({...pre,...change},origin)).status,400)
 const good={preflightOnly:true,target:'verified',cards}
 for(result of [null,{...good,companyId:'company'},{...good,target:'disputed'},{...good,cards:[{...cards[0],version:2}]}]){
   assert.equal((await post(pre,origin)).status,403)
 }
 result=good
 assert.deepEqual(await (await post(pre,origin)).json(),{preflightOnly:true,target:'verified',count:1})
 assert.equal(sent.actor,'staff')
 assert.equal(sent.action,'reviewPreflight')
 assert.equal((await post(excerpt)).status,403)
 assert.equal((await post({...excerpt,actor:'other'},origin)).status,400)
 assert.equal((await post({...excerpt,index:25},origin)).status,400)
 const valid={card_id:card.card_id,version:1,text:'fixture',expiresAt:Date.now()+20000}
 for(result of [null,{...valid,version:2},{...valid,expiresAt:0},{...valid,text:' '},{...valid,path:'private'}]){
   const denied=await post(excerpt,origin)
   assert.equal(denied.status,403)
   assert.deepEqual(await denied.json(),{})
 }
 result=valid
 const shown=await post(excerpt,origin)
 assert.match(shown.headers.get('cache-control'),/no-store/)
 assert.equal((await shown.json()).text,'fixture')
 assert.equal(sent.actor,'staff')
 assert.match(sent.sessionRef,/^[0-9a-f]{64}$/)
 result={...data,private:'secret'}
 assert.equal((await post()).status,503)
 result=data;withdraw=true
 assert.equal((await post()).status,403)
})

const {prepareKnowledgeDecision}=load('src/lib/knowledge-decision-session.ts',{'./knowledge-queue':contract})
test('knowledge decision pins pending versions, confirms once and only rechecks lost reply',async()=>{
 const preview={available:true,inbox:0,pending:1,more:false,items:[{...card,status:'pending_review'}]}
 let writes=0,reads=0,active=true,version=1
 const decisions={async prepare({cards,target}){
   assert.deepEqual(cards,[{card_id:card.card_id,version:1}])
   return Object.assign(async()=>{writes++;throw Error('lost')},{status:async()=>{
     reads++
     return {count:1,target,items:[{...cards[0],version,status:target}]}
   }})
 }}
 const prepare=(q,ids)=>prepareKnowledgeDecision(q,ids,'verified',decisions,async()=>active)
 assert.equal(await prepare(data,[0]),null)
 for(const ids of [[],[0,0],[1],[-1]])assert.equal(await prepare(preview,ids),null)
 const handle=await prepare(preview,[0])
 preview.items[0].version++
 assert.equal(await handle.status(),null)
 assert.equal(reads,0)
 await Promise.all([handle.confirm(),handle.confirm()])
 assert.equal(writes,1)
 assert.deepEqual(await handle.status(),{count:1,target:'verified'})
 version++
 assert.equal(await handle.status(),null)
 active=false
 assert.equal(await handle.status(),null)
 handle.close()
 active=true
 assert.equal(await handle.status(),null)
 assert.equal(reads,2)
 assert.equal(writes,1)
})
test('logout during confirmation suppresses success and invalidates the old handle permanently',async()=>{
 const q={available:true,inbox:0,pending:1,more:false,items:[{...card,status:'pending_review'}]}
 let active=true,reads=0
 const handle=await prepareKnowledgeDecision(q,[0],'disputed',{async prepare({cards,target}){
   const reply={count:1,target,items:[{...cards[0],status:target}]}
   return Object.assign(async()=>{active=false;return reply},{status:async()=>{reads++;return reply}})
 }},async()=>active)
 assert.equal(await handle.confirm(),null)
 active=true
 assert.equal(await handle.status(),null)
 assert.equal(reads,0)
})
test('preview reads only the original pending version, with no identity fields or stale content',async()=>{
 const {readKnowledgeExcerpt}=load('src/lib/knowledge-decision-session.ts',{'./knowledge-queue':contract})
 const preview={available:true,inbox:0,pending:1,more:false,items:[{...card,status:'pending_review'}]}
 let calls=0,active=true
 const lookup=(reader,q=preview)=>readKnowledgeExcerpt(q,0,reader,async()=>active)
 const read=async input=>{calls++;assert.deepEqual(input,{card_id:card.card_id,version:1})
   return {...input,text:'合成原文',internal:'omitted'}}
 assert.equal(await lookup(read,data),null)
 assert.equal(calls,0)
 assert.deepEqual(await lookup(read),{version:1,text:'合成原文'})
 for(const patch of [{card_id:'b'.repeat(64)},{version:2},{text:''},{text:'x'.repeat(30001)}]){
   assert.equal(await lookup(async input=>({...await read(input),...patch})),null)
 }
 assert.equal(await lookup(async input=>{active=false;return read(input)}),null)
})
test('only explicit pre-write expiry permits restarting with a fresh preview',async()=>{
 const q={available:true,inbox:0,pending:1,more:false,items:[{...card,status:'pending_review'}]}
 for(const expired of [true,false]){
   let active=true,attempts=0,reads=0
   const handle=await prepareKnowledgeDecision(q,[0],'verified',{async prepare(){
     return Object.assign(async()=>{
       attempts++
       throw Object.assign(Error('REVIEW_BATCH_EXPIRED'),{code:expired?'REVIEW_BATCH_EXPIRED':'NETWORK'})
     },{status:async()=>{reads++;return null}})
   }},async()=>active)
   assert.equal(await handle.restartRequired(),false)
   assert.equal(await handle.confirm(),null)
   assert.equal(await handle.restartRequired(),expired)
   assert.equal(await handle.status(),null)
   assert.equal(reads,expired?0:1)
   assert.equal(await handle.confirm(),null)
   assert.equal(attempts,1)
   active=false
   assert.equal(await handle.restartRequired(),false)
   active=true
   assert.equal(await handle.restartRequired(),false)
 }
})
test('review host discards superseded queues, pins server versions and closes on session change',async()=>{
 const {knowledgeReviewSession}=load('src/lib/knowledge-decision-session.ts',{'./knowledge-queue':contract})
 let session='a'.repeat(64),reads=0,writes=0
 const preview={available:true,inbox:0,pending:1,more:false,items:[{...card,status:'pending_review'}]}
 const host=knowledgeReviewSession(async()=>session,async()=>preview,{async prepare({cards}){
   assert.equal(cards[0].version,1)
   return Object.assign(async()=>{writes++},{status:async()=>null})
 }},async c=>{reads++;return {...c,text:'fixture'}})
 const old=await host.refresh()
 old.queue.items[0].version=99
 const pending=await old.prepare([0],'verified')
 const current=await host.refresh()
 assert.equal(await pending.confirm(),null)
 assert.equal(await old.excerpt(0),null)
 const retained=await current.excerpt(0)
 assert.deepEqual(retained,{version:1,text:'fixture'})
 const next=await current.prepare([0],'disputed')
 session='b'.repeat(64)
 assert.equal(await next.confirm(),null)
 session='a'.repeat(64)
 assert.equal(await host.refresh(),null)
 assert.equal(await current.excerpt(0),null)
 assert.equal(retained.text,null)
 assert.deepEqual([reads,writes],[1,0])
})
test('late private queue and excerpt cannot cross refresh or logout',async()=>{
 const {knowledgeReviewSession}=load('src/lib/knowledge-decision-session.ts',{'./knowledge-queue':contract})
 const queue={available:true,inbox:0,pending:1,more:false,items:[{...card,status:'pending_review'}]}
 const start=Promise.withResolvers(),delay=Promise.withResolvers()
 const reading=Promise.withResolvers(),release=Promise.withResolvers()
 let count=0
 const host=knowledgeReviewSession(async()=>'a'.repeat(64),async()=>{
   if(++count===1){start.resolve();await delay.promise}
   return queue
 },{},async c=>{reading.resolve();await release.promise;return {...c,text:'private'}})
 const first=host.refresh()
 await start.promise
 const current=await host.refresh()
 delay.resolve()
 assert.equal(await first,null)
 const pending=current.excerpt(0)
 await reading.promise
 host.close()
 release.resolve()
 assert.equal(await pending,null)
 assert.equal(await host.refresh(),null)
})
test('host logout closes pending review before directory revocation propagates',async()=>{
 const {knowledgeReviewSession}=load('src/lib/knowledge-decision-session.ts',{'./knowledge-queue':contract})
 const queue={available:true,inbox:0,pending:1,more:false,items:[{...card,status:'pending_review'}]}
 const logout=new AbortController()
 let submissions=0,reads=0
 const create=()=>knowledgeReviewSession(async()=>'a'.repeat(64),async()=>queue,{async prepare(){
   return Object.assign(async()=>{submissions++},{status:async()=>null})
 }},async()=>{reads++},logout.signal)
 const host=create()
 const current=await host.refresh()
 const request=await current.prepare([0],'verified')
 logout.abort()
 assert.equal(await request.confirm(),null)
 assert.equal(await current.excerpt(0),null)
 assert.equal(await host.refresh(),null)
 assert.equal(await create().refresh(),null)
 assert.deepEqual([submissions,reads],[0,0])
})
test('retained excerpt loses content on original expiry, refresh and logout',async()=>{
 const {knowledgeReviewSession}=load('src/lib/knowledge-decision-session.ts',{'./knowledge-queue':contract})
 const queue={available:true,inbox:0,pending:1,more:false,items:[{...card,status:'pending_review'}]}
 const logout=new AbortController()
 let allowed=true
 const host=knowledgeReviewSession(async()=>'a'.repeat(64),async()=>queue,{},async c=>({...c,get text(){return allowed?'fixture':null}}),logout.signal)
 const page=await host.refresh(),first=await page.excerpt(0)
 assert.equal(first.text,'fixture')
 allowed=false
 assert.equal(first.text,null)
 allowed=true
 assert.equal(first.text,null)
 const second=await page.excerpt(0)
 const next=await host.refresh()
 assert.equal(second.text,null)
 const last=await next.excerpt(0)
 assert.equal(last.text,'fixture')
 logout.abort()
 assert.equal(last.text,null)
 assert.doesNotMatch(JSON.stringify([first,second,last]),/fixture/)
})
test('confirm retires only pinned excerpts even if reply is lost and a late read completes',async()=>{
 const {knowledgeReviewSession}=load('src/lib/knowledge-decision-session.ts',{'./knowledge-queue':contract})
 const items=['a','b'].map(c=>({...card,card_id:c.repeat(64),status:'pending_review'}))
 let hold=false,release,started
 const waiting=new Promise(resolve=>{started=resolve})
 const host=knowledgeReviewSession(async()=>'a'.repeat(64),async()=>({available:true,inbox:0,pending:2,more:false,items}),
   {async prepare(){return Object.assign(async()=>{throw Error('lost')},{status:async()=>null})}},
   async c=>{if(hold){started();await new Promise(resolve=>{release=resolve})}return {...c,text:'fixture'}})
 const page=await host.refresh()
 const [one,two]=await Promise.all([page.excerpt(0),page.excerpt(1)])
 const indices=[0]
 const prepared=await page.prepare(indices,'verified')
 indices[0]=1
 assert.equal(one.text,'fixture')
 hold=true
 const late=page.excerpt(0)
 await waiting
 const confirmation=prepared.confirm()
 assert.equal(one.text,null)
 assert.equal(two.text,'fixture')
 release()
 assert.equal(await late,null)
 assert.equal(await confirmation,null)
 hold=false
 assert.equal(await page.excerpt(0),null)
 assert.equal(two.text,'fixture')
})

test('preview hints are bounded to current approved vocabulary, session and queue position',async()=>{
 const {knowledgeReviewSession}=load('src/lib/knowledge-decision-session.ts',{'./knowledge-queue':contract})
 const items=['a','b'].map(c=>({...card,card_id:c.repeat(64),status:'pending_review'}))
 let values=['size_limit','eligible'],session='a'.repeat(64)
 const host=knowledgeReviewSession(async()=>session,async()=>({available:true,inbox:0,pending:2,more:false,items}),
   {},async()=>null,undefined,async queue=>{queue.items.reverse();return values})
 const page=await host.refresh()
 values[0]='private'
 assert.equal(page.previewHint(0),'size_limit')
 assert.match(page.previewMessage(0),/32 MiB/)
 assert.equal(page.previewHint('0'),null)
 assert.equal(page.previewHint(2),null)
 assert.equal(await page.excerpt(1),null)
 for(values of [['eligible'],['eligible','private'],['eligible','constructor'],Array(2)]){
   const next=await host.refresh()
   assert.equal(next.previewHint(0),null)
   assert.equal(next.previewMessage(1),null)
 }
 assert.equal(page.previewMessage(0),null)
 values=['unsupported_format','registration_unavailable']
 const last=await host.refresh()
 assert.match(last.previewMessage(0),/格式/)
 host.close()
 assert.equal(last.previewHint(0),null)
})

test('portal checks the original ERP login across requests even for the same employee',async()=>{
 const {portalIdentity,bindPortalSession}=load('src/lib/knowledge-portal-session.ts')
 let token='fixture-one',actor='employee',grant=true
 const controller=new AbortController()
 const current=()=>portalIdentity(new NextRequest('http://localhost/api/v1/knowledge',{
   signal:controller.signal,headers:{cookie:'auth-token='+token}
 }),async()=>({id:actor,role:'super-admin'}))
 const initial=await current()
 assert.deepEqual(Object.keys(initial).sort(),['actor','sessionRef'])
 const resolve=bindPortalSession(initial,current,async id=>id==='employee'&&grant)
 assert.equal(await resolve(),initial.sessionRef)
 token='fixture-two'
 assert.equal(await resolve(),null)
 token='fixture-one';actor='peer'
 assert.equal(await resolve(),null)
 actor='employee';grant=false
 assert.equal(await resolve(),null)
 grant=true;controller.abort()
 assert.equal(await resolve(),null)
})

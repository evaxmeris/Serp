const test=require('node:test'),assert=require('node:assert/strict'),ts=require('typescript')
const lib={}
new Function('exports','require',ts.transpileModule(require('fs').readFileSync('src/lib/workbench-task-session.ts','utf8'),{compilerOptions:{module:1,target:9}}).outputText)(lib,require)
test('server retains original page, rotating cursor and cancelling in-flight reads',async()=>{
 const page={afterTaskId:'private',rows:[{kind:'knowledge',state:'assigned',outcome:null,taskId:'private'}]}
 const api={invalidateTaskClient(){},async taskInbox(){return page},async continueTaskInbox(c,p){assert.equal(p,page);return {...page,afterTaskId:null}}}
 const create=()=>lib.workbenchTaskSession({transport:{},callTool(){}},api,async()=>true)
 const session=create(),first=await session.first()
 assert(!JSON.stringify(first).includes('private'))
 assert.equal(await create().next(first.cursor),null)
 assert.equal((await session.next(first.cursor)).cursor,null)
 assert.equal(await session.next(first.cursor),null)
 api.taskInbox=async()=>{session.close();return page}
 assert.equal(await session.first(),null)
 assert.equal(await session.first(),null)
})
const path=require('node:path')
const file=path.resolve('../enterprise-brain/src/eb/task_client.mjs')
test('enterprise client rejects resumed page after transport replacement',{skip:!require('fs').existsSync(file)},async()=>{
 const api=await import(require('node:url').pathToFileURL(file).href)
 const rows=Array.from({length:11},(_,i)=>({taskId:'task-'+i,assignmentId:i.toString(16).padStart(64,'0'),kind:'gap',state:'assigned',outcome:null}))
 const client={transport:{},async callTool({arguments:args}){
   const start=args.afterTaskId?10:0
   return {content:[{type:'text',text:JSON.stringify(rows.slice(start,start+args.limit))}]}
 }}
 const session=lib.workbenchTaskSession(client,api,async()=>true)
 const first=await session.first()
 assert.equal(first.rows.length,10)
 assert.equal((await session.next(first.cursor)).rows.length,1)
 const second={...client}
 const logout=lib.workbenchTaskSession(second,api,async()=>true)
 await logout.first()
 logout.close()
 await assert.rejects(api.taskInbox(second))
 const retry=await session.first()
 client.transport={}
 assert.equal(await session.next(retry.cursor),null)
 assert.equal(await session.first(),null)
})
test('detail binds original assignment and strips internal identifiers',async()=>{
 let active=true,hook=()=>{}
 const page={afterTaskId:null,rows:[{taskId:'private',assignmentId:'original',kind:'knowledge',state:'assigned',outcome:null}],
   async select(id,assignment){
     assert.equal(id,'private');assert.equal(assignment,'original')
     hook()
     return {hit:{topic:'topic',summary:'review',version:2,card_id:'private'},prepare(){}}
   }}
 const create=()=>lib.workbenchTaskSession({transport:{},callTool(){}},{invalidateTaskClient(){},taskInbox:async()=>page},async()=>active)
 const session=create(),key=(await session.first()).rows[0].selection
 assert.equal(await create().detail(key),null)
 const retained=await session.detail(key),cached=retained.hit
 assert.deepEqual(retained,{kind:'knowledge',hit:{topic:'topic',summary:'review',version:2}})
 const current=(await session.first()).rows[0].selection
 assert.equal(retained.hit,null)
 assert.equal(cached.summary,null)
 assert.doesNotMatch(JSON.stringify(cached),/review/)
 assert.equal(await session.detail(key),null)
 hook=()=>{active=false}
 assert.equal(await session.detail(current),null)
 active=true
 hook=()=>session.close()
 assert.equal(await session.detail(current),null)
})
test('confirmed feedback focuses the next assignment without opening details', {skip:!require('fs').existsSync(file)},async()=>{
 const api=await import(require('node:url').pathToFileURL(file).href)
 const rows=['a','b'].map(id=>({taskId:id,assignmentId:id.repeat(64),kind:'gap',state:'assigned',outcome:null}))
 const calls=[]
 const client={transport:{},async callTool({name}){
   calls.push(name)
   return {content:[{type:'text',text:JSON.stringify(rows)}]}
 }}
 const session=lib.workbenchTaskSession(client,api,async()=>true)
 const token=(await session.first()).rows[0].selection
 assert.equal(await session.afterFeedback(token,'missing'),null)
 Object.assign(rows[0],{state:'feedback_recorded',outcome:'missing'})
 const next=await session.afterFeedback(token,'missing')
 assert.deepEqual(next.rows.map(r=>r.focused),[false,true])
 assert.equal(await session.detail(token),null)
 assert(calls.every(name=>name==='kb_task_inbox'))
})
test('prepared operation is single use, readback survives navigation but not logout',{skip:!require('fs').existsSync(file)},async()=>{
 const api=await import(require('node:url').pathToFileURL(file).href)
 const row={taskId:'gap',assignmentId:'c'.repeat(64),kind:'gap',state:'assigned',outcome:null}
 const calls=[]
 const client={transport:{},async callTool({name,arguments:args}){
   calls.push(name)
   if(name==='kb_task_feedback'){
     assert.equal(args.outcome,'missing')
     Object.assign(row,{state:'feedback_recorded',outcome:'missing'})
     throw Error('lost reply')
   }
   return {content:[{type:'text',text:JSON.stringify(name==='kb_task_inbox'?[row]:row)}]}
 }}
 const session=lib.workbenchTaskSession(client,api,async()=>true)
 const token=(await session.first()).rows[0].selection
 assert.equal(session.prepareFeedback(token,'missing'),null)
 assert.deepEqual(await session.detail(token),{kind:'gap',hit:null})
 assert.equal(session.prepareFeedback(token,'adopted'),null)
 const op=session.prepareFeedback(token,'missing'),second=session.prepareFeedback(token,'missing')
 assert.equal(await op.submit(false),null)
 assert.equal(await op.status(),'unavailable')
 await Promise.all([op.submit(true),op.submit(true),second.submit(true)])
 await session.first()
 assert.equal(await op.status(),'confirmed')
 assert.equal(calls.filter(c=>c==='kb_task_feedback').length,1)
 session.close()
 const total=calls.length
 assert.equal(await op.status(),'unavailable')
 assert.equal(calls.length,total)
})
test('continue across completed pages using only the current server cursor',{skip:!require('fs').existsSync(file)},async()=>{
 const api=await import(require('node:url').pathToFileURL(file).href)
 const rows=Array.from({length:61},(_,i)=>({taskId:'task-'+i,assignmentId:i.toString(16).padStart(64,'0'),kind:'gap',
   state:i===60?'assigned':'feedback_recorded',outcome:i===60?null:'missing'}))
 const client={transport:{},async callTool({name,arguments:args}){
   assert.equal(name,'kb_task_inbox')
   const start=rows.findIndex(r=>r.taskId===args.afterTaskId)+1
   return {content:[{type:'text',text:JSON.stringify(rows.slice(start,start+args.limit))}]}
 }}
 const session=lib.workbenchTaskSession(client,api,async()=>true)
 const first=await session.first()
 const waiting=await session.continuePending(first.cursor)
 assert(waiting.cursor)
 assert.equal(await session.continuePending(first.cursor),null)
 const found=await session.continuePending(waiting.cursor)
 assert.equal(found.rows.length,1)
 assert(found.rows[0].focused)
})
test('lesson page keeps IDs private, rotates on pagination and checks withdrawal',{skip:!require('fs').existsSync(file)},async()=>{
 const api=await import(require('node:url').pathToFileURL(file).href)
 const row={taskId:'private-task',assignmentId:'b'.repeat(64),kind:'knowledge',state:'feedback_recorded',outcome:'adopted'}
 let revoked=false
 const client={transport:{},async callTool({name,arguments:args}){
   const value=name==='kb_task_receipt'?(revoked?null:row):name==='kb_task_plans'?
    (args.afterPlanId?['private-last']:Array.from({length:10},(_,i)=>'private-'+i)):
    name==='kb_lesson_status'?{status:'NEED_REPLICATION',canPublish:false}:[row]
   return {content:[{type:'text',text:JSON.stringify(value)}]}
 }}
 const session=lib.workbenchTaskSession(client,api,async()=>true)
 const first=await session.first()
 const originalLesson=first.rows[0].lesson
 const list=await session.lessonPlans(originalLesson)
 assert(!JSON.stringify({first,list}).includes('private'))
 const retainedToken=list.items[0],retainedCursor=list.more
 const retainedStatus=await session.lessonStatus(retainedToken)
 assert.deepEqual(retainedStatus,{status:'NEED_REPLICATION',canPublish:false})
 const last=await session.lessonPlans(list.more)
 assert.equal(last.items.length,1)
 assert.equal(retainedStatus.status,null)
 assert.equal(list.more,null)
 assert.deepEqual(list.items,[])
 assert.equal(await session.lessonPlans(retainedCursor),null)
 assert.equal(await session.lessonStatus(retainedToken),null)
 const beforeWithdrawal=await session.lessonStatus(last.items[0])
 assert.equal(beforeWithdrawal.status,'NEED_REPLICATION')
 revoked=true
 assert.equal(await session.lessonStatus(last.items[0]),null)
 assert.equal(beforeWithdrawal.status,null)
 assert.deepEqual(last.items,[])
 assert.doesNotMatch(JSON.stringify(beforeWithdrawal),/NEED_REPLICATION/)
 session.close()
 assert.deepEqual(first.rows,[])
 assert.equal(await session.lessonPlans(originalLesson),null)
})
test('late lesson status is discarded when the operator refreshes the inbox',async()=>{
 let release,started
 const waiting=new Promise(resolve=>{started=resolve})
 const row={kind:'knowledge',state:'feedback_recorded',outcome:'incorrect',taskId:'a',assignmentId:'b'}
 const api={async taskInbox(){return {rows:[row]}},async taskLessonPlans(){
   return {planIds:['private'],status(){return new Promise(resolve=>{release=resolve;started()})}}
 }}
 const desk=lib.workbenchTaskSession({transport:{},callTool(){}},api,async()=>true)
 const first=await desk.first()
 const previousLesson=first.rows[0].lesson
 const plans=await desk.lessonPlans(previousLesson)
 const late=desk.lessonStatus(plans.items[0])
 await waiting
 const fresh=await desk.first()
 assert.deepEqual(first.rows,[])
 assert.notEqual(previousLesson,fresh.rows[0].lesson)
 release({status:'READY_FOR_REVIEW',canPublish:false})
 assert.equal(await late,null)
 assert.equal(await desk.lessonPlans(previousLesson),null)
})
test('empty or unavailable inbox clears previous selections and plan handles',async()=>{
 const assigned={taskId:'private',assignmentId:'assignment',state:'assigned',kind:'knowledge',outcome:null}
 const api={async taskInbox(){return {rows:[assigned,{...assigned,state:'feedback_recorded',outcome:'incorrect'}]}},
   async taskLessonPlans(){return {planIds:['private'],async status(){return {status:'INCOMPLETE',canPublish:false}}}}}
 const initial=api.taskInbox
 const session=lib.workbenchTaskSession({transport:{},callTool(){}},api,async()=>true)
 for(const failure of [false,true]){
   api.taskInbox=initial
   const {rows}=await session.first()
   const plan=await session.lessonPlans(rows[1].lesson)
   api.taskInbox=async()=>{if(failure)throw Error('private');return {rows:[]}}
   assert.deepEqual(await session.first(),failure?null:{rows:[],cursor:null})
   assert.equal(await session.detail(rows[0].selection),null)
   assert.equal(await session.lessonPlans(rows[1].lesson),null)
   assert.equal(await session.lessonStatus(plan.items[0]),null)
 }
})
test('lost authorization, failed lookup, transport replacement or logout invalidates retained work exactly once',async()=>{
 for(const mode of ['denied','error','switch','logout','already']){
   const logout=new AbortController(),transport={},client={transport,callTool(){}}
   let invalidated=0,live=true,calls=0
   const page={afterTaskId:null,rows:[{taskId:'fixture',assignmentId:'first',kind:'knowledge',state:'assigned',outcome:null}],
     async select(){return {hit:{topic:'sample',summary:'fixture',version:1},prepare(){return async()=>{calls++;return 'recorded'}}}}}
   const api={invalidateTaskClient(c){assert.equal(c,client);invalidated++},taskInbox:async()=>page}
   if(mode==='already')logout.abort()
   const host=lib.workbenchTaskSession(client,api,async()=>{
     if(!live&&mode==='error')throw Error('directory unavailable')
     return live
   },logout.signal)
   if(mode!=='already'){
     const retainedRow=(await host.first()).rows[0]
     assert.equal(Object.hasOwn(retainedRow,"lesson"),false)
     const key=retainedRow.selection
     const detail=await host.detail(key)
     const retained=detail.hit
     const op=host.prepareFeedback(key,'adopted')
     if(mode==='switch')client.transport={}
     else if(mode==='logout')logout.abort()
     else live=false
     assert.equal(await host.detail(key),null)
     live=true;client.transport=transport
     assert.equal(retainedRow.selection,null)
     assert.equal(retainedRow.kind,null)
     assert.equal(retainedRow.state,null)
     assert.equal(retained.summary,null)
     assert.equal(detail.hit,null)
     assert.equal(await op.submit(true),null)
     assert.equal(calls,0)
   }
   assert.equal(await host.first(),null)
   assert.equal(invalidated,1)
   host.close();logout.abort()
   assert.equal(invalidated,1)
 }
})
test('workbench filters on the server, rotates cursor and rejects mixed continuation',async()=>{
 const states=[]
 const row=state=>({kind:'knowledge',taskId:'internal',assignmentId:'private',state,outcome:state==='assigned'?null:'adopted'})
 const api={invalidateTaskClient(){},async taskInbox(client,{state}){
   states.push(state)
   return {rows:[row(state)],afterTaskId:'next'}
 },async continueTaskInbox(){return {rows:[row('assigned')],afterTaskId:null}}}
 const host=lib.workbenchTaskSession({transport:{},callTool(){}},api,async()=>true)
 const pending=await host.first('assigned')
 assert.ok(pending.rows[0].selection)
 const done=await host.first('feedback_recorded')
 assert.equal(done.rows[0].selection,null)
 assert.equal(await host.next(pending.cursor),null)
 assert.equal(await host.next(done.cursor),null)
 assert.equal(await host.first('other'),null)
 assert.deepEqual(states,['assigned','feedback_recorded'])
 const fresh=await host.first('assigned')
 assert.ok(await host.afterFeedback(fresh.rows[0].selection,'adopted'))
 assert.deepEqual(states.slice(-2),['assigned','assigned'])
})
test('real enterprise task client carries assigned filter across pages',{skip:!require('fs').existsSync(file)},async()=>{
 const api=await import(require('node:url').pathToFileURL(file).href)
 const rows=Array.from({length:11},(_,i)=>({taskId:'task-'+i,assignmentId:i.toString(16).padStart(64,'0'),kind:'gap',state:'assigned',outcome:null}))
 const seen=[]
 const client={transport:{},async callTool({arguments:args}){
   seen.push(args.state)
   const start=args.afterTaskId?10:0
   return {content:[{type:'text',text:JSON.stringify(rows.slice(start,start+args.limit))}]}
 }}
 const host=lib.workbenchTaskSession(client,api,async()=>true)
 const first=await host.first('assigned')
 const next=await host.next(first.cursor)
 assert.equal(next.rows.length,1)
 const old=next.rows[0]
 const refreshed=await host.afterFeedback(old.selection,'missing')
 assert.equal(refreshed.rows.length,10)
 assert.equal(old.selection,null)
 assert.ok(seen.length>=3&&seen.every(state=>state==='assigned'))
 assert.equal(await host.first('feedback_recorded'),null)
 assert.equal(seen.at(-1),'feedback_recorded')
})
test('refresh rechecks only the selected lesson and discards late status after another selection',async()=>{
 let release,start
 const pending=new Promise(resolve=>{start=resolve})
 const row={kind:'knowledge',state:'feedback_recorded',outcome:'adopted',taskId:'a',assignmentId:'b'}
 let count=0
 const api={invalidateTaskClient(){},async taskInbox(){return {rows:[row]}},async taskLessonPlans(){
   return {planIds:['a','b'],async status(index){
     count++
     if(count===2){start();return new Promise(resolve=>{release=resolve})}
     return count===5?null:{status:index?'INCOMPLETE':'NEED_REPLICATION',canPublish:false}
   }}
 }}
 const desk=lib.workbenchTaskSession({transport:{},callTool(){}},api,async()=>true)
 assert.equal(await desk.refreshLesson(),null)
 const first=await desk.first('feedback_recorded')
 const list=await desk.lessonPlans(first.rows[0].lesson)
 const prior=await desk.lessonStatus(list.items[0])
 const late=desk.refreshLesson()
 assert.equal(prior.status,null)
 await pending
 const second=await desk.lessonStatus(list.items[1])
 release({status:'NEED_REPLICATION',canPublish:false})
 assert.equal(await late,null)
 const refreshed=await desk.refreshLesson()
 assert.equal(second.status,null)
 assert.equal(refreshed.status,'INCOMPLETE')
 assert.equal(await desk.refreshLesson(),null)
 assert.equal(refreshed.status,null)
 assert.equal(await desk.refreshLesson(),null)
 assert.equal(count,5)
 await desk.lessonStatus(list.items[0])
 await desk.first()
 assert.equal(await desk.refreshLesson(),null)
 desk.close()
})
test('expired workbench connection hides cached pages and blocks dispatch without another remote call',async()=>{
 let live=true,closed=0,writes=0
 const api={taskSessionActive:()=>live,invalidateTaskClient(){closed++},async taskInbox(){
   return {afterTaskId:'hidden',rows:[{taskId:'task',assignmentId:'assignment',kind:'knowledge',state:'assigned',outcome:null}],
     async select(){return {hit:{topic:'test',summary:'internal',version:1},prepare:()=>async()=>{writes++;return 'recorded'}}}}
 }}
 const desk=lib.workbenchTaskSession({transport:{},callTool(){}},api,async()=>true)
 const page=await desk.first(),id=page.rows[0].selection,detail=await desk.detail(id)
 const feedback=desk.prepareFeedback(id,'adopted')
 assert.ok(page.cursor&&detail.hit)
 live=false
 assert.deepEqual(page.rows,[])
 assert.equal(page.cursor,null)
 assert.equal(detail.hit,null)
 live=true
 assert.equal(await feedback.submit(true),null)
 assert.equal(await desk.first(),null)
 assert.deepEqual([closed,writes],[1,0])
})
test('enterprise deadline clears ERP response and stops polling at the boundary',{skip:!require('fs').existsSync(file)},async t=>{
 const api=await import(require('node:url').pathToFileURL(file).href)
 let now=1000,calls=0
 t.mock.method(Date,'now',()=>now)
 const client={transport:{},async callTool(){
   calls++
   return {_meta:{'enterprise-brain/sessionExpiresAt':1100},content:[{type:'text',text:JSON.stringify([
     {taskId:'task',assignmentId:'a'.repeat(64),kind:'gap',state:'assigned',outcome:null}
   ])}]}
 }}
 const desk=lib.workbenchTaskSession(client,api,async()=>true)
 const page=await desk.first()
 assert.equal(page.rows.length,1)
 const previous=calls
 now=1100
 assert.deepEqual(page.rows,[])
 assert.equal(await desk.first(),null)
 assert.equal(calls,previous)
})
test('lesson display lifetime is scoped, never serialized and irreversible once expired',async()=>{
 const row={kind:'knowledge',state:'feedback_recorded',outcome:'adopted',taskId:'a',assignmentId:'b'}
 let end=Date.now()+30000
 const api={invalidateTaskClient(){},async taskInbox(){return {rows:[row]}},async taskLessonPlans(){
   return {planIds:['a'],async status(){return {status:'INCOMPLETE',canPublish:false,get expiresAt(){return end}}}}
 }}
 const desk=lib.workbenchTaskSession({transport:{},callTool(){}},api,async()=>true)
 const first=await desk.first('feedback_recorded')
 const list=await desk.lessonPlans(first.rows[0].lesson)
 const view=await desk.lessonStatus(list.items[0])
 assert.ok(view.ttlMs>0&&view.ttlMs<=30000)
 assert.deepEqual(JSON.parse(JSON.stringify(view)),{status:'INCOMPLETE',canPublish:false})
 end=Date.now()-1
 assert.equal(view.ttlMs,0)
 end=Date.now()+30000
 assert.equal(view.status,null)
 const fresh=await desk.lessonStatus(list.items[0])
 desk.close()
 assert.equal(fresh.ttlMs,0)
})
test('ERP uses the earlier enterprise assignment and login deadline',{skip:!require('fs').existsSync(file)},async()=>{
 const api=await import(require('node:url').pathToFileURL(file).href)
 const row={taskId:'private-task',assignmentId:'b'.repeat(64),kind:'knowledge',state:'feedback_recorded',outcome:'adopted'}
 for(const shortSession of [true,false]){
   const now=Date.now()
   const client={transport:{},async callTool({name}){
     const value=name==='kb_task_receipt'?row:name==='kb_task_plans'?['private-plan']:
       name==='kb_lesson_status'?{status:'NEED_REPLICATION',canPublish:false}:[row]
     return {_meta:{'enterprise-brain/sessionExpiresAt':now+(shortSession?30000:60000),
       'enterprise-brain/assignmentExpiresAt':now+(shortSession?60000:30000)},
       content:[{type:'text',text:JSON.stringify(value)}]}
   }}
   const desk=lib.workbenchTaskSession(client,api,async()=>true)
   const first=await desk.first()
   const list=await desk.lessonPlans(first.rows[0].lesson)
   const shown=await desk.lessonStatus(list.items[0])
   assert.ok(shown.ttlMs>0&&shown.ttlMs<=30000)
   desk.close()
   assert.equal(shown.status,null)
 }
})
test('page watchers retire old references and late notices cannot clear the next page',async()=>{
 const listeners=[]
 const api={invalidateTaskClient(){},async taskInbox(){return {rows:[{kind:'gap',state:'assigned'}]}},
   watchTaskInbox(client,page,options){listeners.push(options);return {close(){}}}}
 const host=lib.workbenchTaskSession({transport:{},callTool(){}},api,async()=>true)
 const before=await host.first(),old=before.rows[0]
 const after=await host.first(),current=after.rows[0]
 assert(listeners[0].signal.aborted)
 assert.equal(old.selection,null)
 listeners[0].onInvalidate()
 assert(current.selection)
 listeners[1].onInvalidate()
 assert.deepEqual(after.rows,[])
 assert.equal(current.kind,null)
 assert(listeners[1].signal.aborted)
 await host.first()
 host.close()
 assert(listeners[2].signal.aborted)
})
test('withdrawal masks a delayed feedback reply while preserving separate status lookup',async()=>{
 let withdraw,finish,started
 const sent=new Promise(resolve=>{started=resolve})
 const operation=Object.assign(()=>{started();return new Promise(resolve=>{finish=resolve})},{status:async()=>'confirmed'})
 const api={invalidateTaskClient(){},watchTaskInbox(c,p,options){withdraw=options.onInvalidate;return {close(){}}},
   async taskInbox(){return {rows:[{kind:'knowledge',state:'assigned'}],async select(){
     return {hit:{topic:'example',summary:'sample',version:1},prepare:()=>operation}
   }}}}
 const host=lib.workbenchTaskSession({transport:{},callTool(){}},api,async()=>true)
 const key=(await host.first()).rows[0].selection
 const detail=await host.detail(key)
 const prepared=host.prepareFeedback(key,'adopted')
 const response=prepared.submit(true)
 await sent
 withdraw()
 finish('recorded')
 assert.equal(await response,null)
 assert.equal(detail.hit,null)
 assert.equal(host.prepareFeedback(key,'adopted'),null)
 assert.equal(await prepared.submit(true),null)
 assert.equal(await prepared.status(),'confirmed')
 host.close()
})
test('only newest detail request can prepare feedback even with a reused prepare function',async()=>{
 let unblock,started,called=0,submits=0
 const waiting=new Promise(resolve=>{started=resolve})
 const prepare=()=>async()=>{submits++;return 'recorded'}
 const page={rows:[{kind:'knowledge',state:'assigned'}],async select(){
   const n=++called
   if(n===2)await new Promise(resolve=>{unblock=resolve;started()})
   return {hit:{summary:String(n)},prepare}
 }}
 const host=lib.workbenchTaskSession({transport:{},callTool(){}},{taskInbox:async()=>page,invalidateTaskClient(){}},async()=>true)
 const key=(await host.first()).rows[0].selection
 const old=await host.detail(key)
 const stale=host.prepareFeedback(key,'adopted')
 const late=host.detail(key)
 await waiting
 const current=await host.detail(key)
 unblock()
 assert.equal(await late,null)
 assert.equal(old.hit,null)
 assert.equal(await stale.submit(true),null)
 assert.equal(current.hit.summary,'3')
 assert.equal(await host.prepareFeedback(key,'adopted').submit(true),'recorded')
 assert.equal(submits,1)
 host.close()
})
test('a status query spanning page retirement is discarded, a fresh query remains possible',async()=>{
 let finish,start,withdraw,checks=0
 const waiting=new Promise(resolve=>{start=resolve})
 const operation=Object.assign(async()=>'recorded',{status:async()=>{
   if(++checks===1)await new Promise(resolve=>{finish=resolve;start()})
   return 'confirmed'
 }})
 const api={invalidateTaskClient(){},watchTaskInbox(c,p,options){withdraw=options.onInvalidate},
   async taskInbox(){return {rows:[{kind:'gap',state:'assigned'}],async select(){return {hit:null,prepare:()=>operation}}}}}
 const host=lib.workbenchTaskSession({transport:{},callTool(){}},api,async()=>true)
 const key=(await host.first()).rows[0].selection
 await host.detail(key)
 const op=host.prepareFeedback(key,'missing')
 assert.equal(await op.submit(true),'recorded')
 const pending=op.status()
 await waiting
 withdraw()
 finish()
 assert.equal(await pending,'unavailable')
 assert.equal(await op.status(),'confirmed')
 host.close()
})

import {randomUUID} from 'node:crypto'

type Submission=(()=>Promise<'recorded'|'duplicate'|'conflict'|null>)&{
  status:()=>Promise<'confirmed'|'pending'|'conflict'|'unavailable'>
}
type Page={
  rows:readonly {taskId:string;assignmentId:string;kind:'knowledge'|'gap';state:'assigned'|'feedback_recorded';outcome:string|null}[]
  afterTaskId:string|null
  nextPending(taskId:string,assignmentId:string,outcome:string):Promise<{page:Page;item:Page['rows'][number]|null}|null>
  select(taskId:string,assignmentId:string):Promise<{prepare:(outcome:string)=>Submission;hit:{topic:string;summary:string;version:number}|null}|null>
}
type Plans={
  planIds:readonly string[]
  next():Promise<Plans|null>
  status(index:number):Promise<{status:string|null;canPublish:false;readonly expiresAt?:number|null}|null>
}
type TaskState=Page['rows'][number]['state']
type Inbox<Client>={
  watchTaskInbox?:(client:Client,page:Page,options:{signal:AbortSignal;onInvalidate:()=>void})=>{close:()=>void}
  taskSessionActive?:(client:Client)=>boolean
  taskLessonPlans?:(client:Client,ref:{taskId:string;assignmentId:string},limit:number)=>Promise<Plans|null>
  invalidateTaskClient:(client:Client)=>void
  taskInbox:(client:Client,options?:{state:TaskState})=>Promise<Page>
  refreshTaskInbox?:(client:Client,page:Page)=>Promise<Page>
  continueTaskInbox:(client:Client,page:Page)=>Promise<Page|null>
}

// 仅在服务端创建。每次登录及受信委托分别持有实例，不接受前端提供身份、页对象或排序边界。
export function workbenchTaskSession<Client extends {transport:unknown;callTool:unknown}>(client:Client,api:Inbox<Client>,checkSession:()=>Promise<boolean>,logout?:AbortSignal){
  const {transport,callTool}=client
  function close(){
    if(closed)return
    closed=true
    logout?.removeEventListener('abort',close)
    invalidate()
    api.invalidateTaskClient(client)
  }
  function connected(){
    if(closed)return false
    // 新版知识服务提供会话期限。旧版仍由原有登录及连接校验决定。
    try{
      if(api.taskSessionActive&&api.taskSessionActive(client)!==true){close();return false}
    }catch{close();return false}
    if(!transport||transport!==client.transport||callTool!==client.callTool||logout?.aborted){
      close()
      return false
    }
    return true
  }
  async function active(){
    if(!connected())return false
    try{if(await checkSession()===true)return connected()}catch{}
    close()
    return false
  }
  const selections=new Map<string,Page['rows'][number]>()
  const lessons=new Map<string,Page['rows'][number]>()
  let plans:Plans|null=null
  let more:string|null=null
  let revision=0
  const reads=new Map<string,symbol>()
  const positions=new Map<string,number>()
  let latestLesson:string|null=null
  let selectionEpoch=0
  function resetPlans(){
    latestLesson=null
    selectionEpoch++
    revision++
    plans=null
    more=null
    positions.clear()
    reads.clear()
  }
  const opening=new Map<string,symbol>()
  const opened=new Map<string,(outcome:string)=>Submission>()
  let page:Page|null=null
  let cursor:string|null=null
  let generation=0
  let watcher:AbortController|undefined
  let closed=false
  if(logout?.aborted)close()
  else logout?.addEventListener('abort',close,{once:true})
  function invalidate(){
    resetPlans()
    lessons.clear()
    selections.clear()
    opening.clear()
    opened.clear()
    page=null
    cursor=null
    generation++
    const previous=watcher
    watcher=undefined
    previous?.abort()
  }
  let state:TaskState|undefined
  async function read(next?:string,requested?:TaskState,refresh=false){
    if(requested!==undefined&&requested!=='assigned'&&requested!=='feedback_recorded')return null
    if(closed||!connected()||next!==undefined&&(!page||!cursor||next!==cursor))return null
    const prior=page
    if(next===undefined)state=requested
    invalidate()
    const version=generation
    try{
      if(!await active()||version!==generation||!connected())return null
      const result=refresh&&prior&&api.refreshTaskInbox
        ?await api.refreshTaskInbox(client,prior)
        :next===undefined?await api.taskInbox(client,state?{state}:undefined):await api.continueTaskInbox(client,prior!)
      if(!result||version!==generation||!await active()||version!==generation||!connected())return null
      if(state&&result.rows.some(r=>r.state!==state))return null
      return present(result)
    }catch{return null}
  }
  function present(result:Page,focus?:Page['rows'][number]|null){
      const version=generation
      const visible=()=>version===generation&&page===result&&connected()
      page=result
      if(api.watchTaskInbox){
        watcher=new AbortController()
        try{
          api.watchTaskInbox(client,result,{signal:watcher.signal,onInvalidate(){
            if(version===generation)invalidate()
          }})
        }catch{
          if(version===generation)invalidate()
          return null
        }
        if(!visible())return null
      }
      cursor=result.afterTaskId?randomUUID():null
      const token=cursor
      const rows=result.rows.map(row=>{
        const {kind,state,outcome}=row
        const selection=state==='assigned'?randomUUID():null
        if(selection)selections.set(selection,row)
        const lesson=api.taskLessonPlans&&state==='feedback_recorded'&&(outcome==='adopted'||outcome==='incorrect')?randomUUID():null
        if(lesson)lessons.set(lesson,row)
        // 宿主可能保留单行引用，关闭页面后仍须遵守会话边界。
        const focused=!!selection&&row===focus
        const visibleRow = {
          get kind(){return visible()?kind:null},
          get state(){return visible()?state:null},
          get outcome(){return visible()?outcome:null},
          get selection(){return visible()?selection:null},
          get focused(){return visible()&&focused}
        }
        if(lesson)Object.defineProperty(visibleRow,'lesson',{enumerable:true,get:()=>visible()?lesson:undefined})
        return Object.freeze(visibleRow as typeof visibleRow & {readonly lesson?:string})
      })
      return Object.freeze({
        get cursor(){return visible()?token:null},
        get rows(){return visible()?rows:[]}
      })
  }
  async function afterFeedback(selection:string,outcome:string){
    if(state)return state==='assigned'&&selections.has(selection)?read(undefined,state,true):null
    return locate(selections.get(selection),outcome)
  }
  async function continuePending(token:string){
    if(state)return null
    const row=page?.rows.at(-1)
    if(!cursor||cursor!==token||!row?.outcome||row.state!=='feedback_recorded'||
      page?.rows.some(item=>item.state==='assigned'))return null
    return locate(row,row.outcome)
  }
  async function locate(row:Page['rows'][number]|undefined,outcome:string){
    const original=page
    const version=generation
    if(!row||!original||!connected())return null
    try{
      if(!await active()||version!==generation||!connected())return null
      const result=await original.nextPending(row.taskId,row.assignmentId,outcome)
      if(!result||version!==generation||!await active()||version!==generation||!connected())return null
      invalidate()
      return present(result.page,result.item)
    }catch{return null}
  }
  async function detail(selection:string){
    const row=selections.get(selection)
    const original=page
    const version=generation
    if(!row||!original||!connected())return null
    const request=Symbol()
    opening.set(selection,request)
    opened.delete(selection)
    const current=()=>version===generation&&opening.get(selection)===request&&connected()
    try{
      if(!await active()||!current())return null
      const view=await original.select(row.taskId,row.assignmentId)
      if(!view||!current()||!await active()||!current())return null
      if((row.kind==='gap')!==(view.hit===null))return null
      const prepare=(outcome:string)=>view.prepare(outcome)
      opened.set(selection,prepare)
      if(row.kind==='gap')return view.hit===null?{kind:row.kind,hit:null}:null
      if(!view.hit)return null
      // 保留上游连接失效语义，避免服务端长期持有可读的旧摘要副本。
      const currentHit=()=>!closed&&connected()&&generation===version&&opened.get(selection)===prepare?view.hit:null
      const hit=Object.freeze({
        get topic(){return currentHit()?.topic??null},
        get summary(){return currentHit()?.summary??null},
        get version(){return currentHit()?.version??null}
      })
      return Object.freeze({kind:row.kind,get hit(){return currentHit()?hit:null}})
    }catch{return null}finally{if(opening.get(selection)===request)opening.delete(selection)}
  }
  // 操作留在受信服务端。翻页后仅能核对已提交的结果，不能借新选择重发。
  function prepareFeedback(selection:string,outcome:string){
    const prepare=opened.get(selection)
    if(!prepare||closed||!connected())return null
    let operation:Submission
    try{operation=prepare(outcome)}catch{return null}
    const version=generation
    let attempted=false,dispatched=false
    const current=()=>!closed&&connected()
    async function status(){
      try{
        const started=generation
        const valid=()=>started===generation&&current()
        if(!dispatched||!valid()||!await active()||!valid())return 'unavailable'
        const result=await operation.status()
        return valid()&&await active()&&valid()?result:'unavailable'
      }catch{return 'unavailable'}
    }
    async function submit(confirm:boolean){
      if(confirm!==true||attempted||!current()||opened.get(selection)!==prepare)return null
      attempted=true
      try{
        if(!await active()||!current()||opened.get(selection)!==prepare)return null
        opened.delete(selection)
        dispatched=true
        const result=await operation()
        return version===generation&&current()&&await active()&&version===generation&&current()?result:null
      }catch{return null}
    }
    return Object.freeze({submit,status})
  }
  async function lessonPlans(token:string){
    const row=lessons.get(token)
    const prior=plans
    if(!api.taskLessonPlans||!connected()||(!row&&(!prior||!more||token!==more)))return null
    resetPlans()
    const current=revision
    try{
      if(!await active()||current!==revision||!connected())return null
      const result=row?await api.taskLessonPlans(client,{taskId:row.taskId,assignmentId:row.assignmentId},10):await prior?.next()
      if(!result||!await active()||current!==revision||!connected())return null
      plans=result
      more=result.planIds.length===10?randomUUID():null
      const items=result.planIds.map((_,i)=>{
        const id=randomUUID()
        positions.set(id,i)
        return id
      })
      const cursor=more
      const visible=()=>current===revision&&connected()&&result.planIds.length===items.length
      return Object.freeze({
        get items(){return visible()?items:[]},
        get more(){return visible()?cursor:null}
      })
    }catch{return null}
  }
  async function refreshLesson(){
    if(!latestLesson)return null
    const pending=lessonStatus(latestLesson)
    const epoch=selectionEpoch
    const result=await pending
    return epoch===selectionEpoch?result:null
  }
  async function lessonStatus(token:string){
    const index=positions.get(token)
    const original=plans
    const current=revision
    if(index===undefined||!original||!connected())return null
    const epoch=++selectionEpoch
    latestLesson=null
    const request=Symbol()
    reads.set(token,request)
    const valid=()=>!closed&&current===revision&&connected()&&reads.get(token)===request
    try{
      if(!await active()||current!==revision||!connected())return null
      const result=await original.status(index)
      if(!result||result.canPublish!==false||!await active()||current!==revision||!connected())return null
      // 复盘期限只用于界面提前清除，不能延长服务端授权期限。
      const deadline=result.expiresAt
      let retired=false
      function remaining(){
        if(retired||!valid()||!result?.status){retired=true;return 0}
        if(deadline===undefined)return null
        const current=result.expiresAt
        if(!deadline||!current||!Number.isSafeInteger(deadline)||!Number.isSafeInteger(current)){
          retired=true
          return 0
        }
        const ms=Math.min(deadline,current)-Date.now()
        if(ms<=0){retired=true;return 0}
        return ms
      }
      if(remaining()===0)return null
      if(epoch===selectionEpoch)latestLesson=token
      const view={get status(){return remaining()===0?null:result.status},canPublish:false as const}
      return Object.freeze(Object.defineProperty(view,'ttlMs',{get:remaining}) as typeof view & {readonly ttlMs:number|null})
    }catch{return null}
  }
  return {lessonPlans,lessonStatus,refreshLesson,detail,prepareFeedback,afterFeedback,continuePending,first:(filter?:TaskState)=>read(undefined,filter),next:(token:string)=>typeof token==='string'?read(token):Promise.resolve(null),
    close}
}

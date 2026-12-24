'use client'
import {useEffect,useLayoutEffect,useRef,useState,type RefObject} from 'react'

type Scope={account:string;version:string;day:string;base:string;digest:string}
type Task={id:string;term:string;task:string;revision:number;status:'TODO'|'ACTIVE'|'BLOCKED'|'DONE'}
type Result={completed?:number;unavailable?:boolean;tasks:Task[];scope?:Scope;name?:string;more?:boolean}
const labels={TODO:'待核对',ACTIVE:'观察中',BLOCKED:'需复查',DONE:'已核对'}

const outcomes={'观察':'ACTIVE','需复查':'BLOCKED','已核对':'DONE'} as const
type Outcome=keyof typeof outcomes
export type TaskPosition={query:string;status:string;key:string;id?:string;offset?:number;top?:number}
export type TaskRecovery={scope:Scope;terms:string[];items:{id:string;revision:number}[];desired?:Task['status'];rejected:boolean}
type Props={checkpoint?:RefObject<TaskRecovery|null>;scope?:Scope;picked?:Set<string>;position?:RefObject<TaskPosition|null>}
function scopeKey(s?:Scope){return s?JSON.stringify([s.account,s.version,s.day,s.base,s.digest]):''}
export default function DayTasks(props:Props){
  return <TaskList key={scopeKey(props.scope)} {...props}/>
}
function TaskList({scope,picked,position,checkpoint}:Props){
  const local=useRef<TaskPosition|null>(null)
  const saved=position??local
  const list=useRef<HTMLDivElement>(null)
  const [data,setData]=useState<Result>(),[message,show]=useState(''),[busy,lock]=useState(false)
  const [page,go]=useState(1),[refresh,update]=useState(0)
  const [query,search]=useState(saved.current?.query??''),[status,filter]=useState(saved.current?.status??'')
  const loadedPage=useRef<number|undefined>(undefined)
  const context=scope??data?.scope
  const key=scopeKey(context)
  const [differences,setDifferences]=useState<{key:string;ids:Set<string>;desired:Task['status']}>()
  const [missingTerms,setMissingTerms]=useState<string[]>([])
  const [onlyDifferences,narrow]=useState(false)
  function compare(expected:TaskRecovery,tasks:Task[]){
    const desired=expected.desired
    if(!desired){
      const terms=new Set(tasks.map(t=>t.term))
      const missing=expected.terms.filter(term=>!terms.has(term))
      setMissingTerms(missing)
      return expected.terms.length-missing.length
    }
    const ids=new Set(expected.items.filter(item=>!tasks.some(t=>t.id===item.id&&
      t.revision===item.revision+1&&t.status===desired)).map(item=>item.id))
    if(ids.size)setDifferences({key:scopeKey(expected.scope),ids,desired})
    return expected.items.length-ids.size
  }
  const conflicts=data&&!data.unavailable&&differences?.key===key?differences:undefined
  const unresolved=conflicts?data?.tasks.filter(t=>conflicts.ids.has(t.id)).length??0:0
  const progress=data&&!data.unavailable&&context&&data.tasks.length?(()=>{
    const counts={TODO:0,ACTIVE:0,BLOCKED:0,DONE:0}
    for(const task of data.tasks){
      if(!Object.hasOwn(counts,task.status))return null
      counts[task.status]++
    }
    const remaining=counts.TODO+counts.ACTIVE+counts.BLOCKED
    const done=scope?counts.DONE:data.completed
    const total=done!==undefined&&Number.isSafeInteger(done)&&done>=0&&Number.isSafeInteger(done+remaining)?done+remaining:null
    return {counts,remaining,done,total}
  })():null
  const needle=query.trim().toLowerCase()
  const visible=data?.tasks.filter(t=>(!onlyDifferences||!conflicts||conflicts.ids.has(t.id))&&(!status||status===t.status)&&t.term.toLowerCase().includes(needle))??[]
  function discard(){
    saved.current=null
    search('');filter('')
  }
  useLayoutEffect(()=>{
    const box=list.current
    if(!data||!box)return
    const old=saved.current
    if(!key||data.unavailable||old&&old.key!==key){
      discard()
      box.scrollTop=0
      return
    }
    if(!old||old.query!==query||old.status!==status){
      saved.current={query,status,key}
      box.scrollTop=0
      return
    }
    const index=old.id?visible.findIndex(t=>t.id===old.id):-1
    const anchor=index>=0?box.children[index]:null
    box.scrollTop=anchor?box.scrollTop+anchor.getBoundingClientRect().top-box.getBoundingClientRect().top+(old.offset??0):old.top??0
  },[data,key,query,status,onlyDifferences])
  function remember(){
    const box=list.current
    if(!data||!box||!key||!box.children.length)return
    const top=box.getBoundingClientRect().top
    const index=Array.from(box.children).findIndex(el=>el.getBoundingClientRect().bottom>top)
    if(index>=0)saved.current={key,query,status,id:visible[index].id,offset:top-box.children[index].getBoundingClientRect().top,top:box.scrollTop}
  }
  const [checked,mark]=useState(new Set<string>())
  const eligible=visible.filter(t=>t.status!=='DONE')
  const selected=eligible.filter(t=>checked.has(t.id+':'+t.revision))
  useLayoutEffect(()=>{mark(new Set())},[query,status,page,onlyDifferences])
  function selectRange(start:number){
    mark(new Set(eligible.slice(start,start+100).map(t=>t.id+':'+t.revision)))
    const box=list.current
    const row=box?.children.item(visible.indexOf(eligible[start]))
    if(box&&row)box.scrollTop+=row.getBoundingClientRect().top-box.getBoundingClientRect().top
  }
  const pending=useRef<AbortController|null>(null)
  const restartNotice=useRef('')
  const paused=useRef(false)
  // Only retain the expected result in memory. Recovery can issue list/inbox reads only.
  const localRecovery=useRef<TaskRecovery|null>(null)
  const recovery=checkpoint??localRecovery
  function restart(notice:string){
    restartNotice.current=notice
    discard()
    go(1)
  }
  // 已有任务（含已完成）不重复登记。每次点击只提交一批，回读后再决定下一批。
  const registered=new Set(data?.tasks.map(t=>t.term))
  const remaining=data&&!data.unavailable?[...picked??[]].filter(term=>!registered.has(term)):[]
  const batch=remaining.slice(0,100)
  async function run(action:'add'|'review'|'batchReview'|'read',task?:Task,outcome?:Outcome){
    if(pending.current||action==='add'&&(!scope||!batch.length))return
    if(action==='review'&&(!task||!outcome||task.status==='DONE'||task.status===outcomes[outcome]))return
    const targets=action==='batchReview'?selected.filter(t=>outcome&&t.status!==outcomes[outcome]):task?[task]:[]
    if(action==='batchReview'&&(!outcome||!targets.length||targets.length>100||
      !window.confirm('将本批勾选中的 '+targets.length+' 项设为「'+labels[outcomes[outcome]]+'」，跳过已是该状态的任务。只更新本人复核进度，不修改投放。确认继续？')))return
    const controller=new AbortController()
    pending.current=controller

    let rejected=false
    let accessNotice=''
    const post=async(body:object)=>{
      const res=await fetch('/api/v1/ads/day-tasks',{method:'POST',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(20000)]),cache:'no-store',
        headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
      if(res.redirected||!res.ok){
        if(res.redirected||res.status===401)accessNotice='登录已失效，请重新登录后刷新个人待办。'
        else if(res.status===403)accessNotice='无法读取个人待办，请核对权限和归档。'
        else if(res.status===404)accessNotice='个人待办服务未开放，请管理员核对开发服务配置。'
        if(action==='batchReview'&&res.status===409&&'action' in body&&body.action==='batchReview')rejected=true
        throw Error(String(res.status))
      }
      const result:Result=await res.json()
      if(!Array.isArray(result.tasks))throw Error()
      if(result.unavailable){
        discard()
        return {unavailable:true,tasks:[],more:result.more}
      }
      return result
    }
    let notice=''
    setDifferences(undefined);setMissingTerms([]);narrow(false)
    mark(new Set())
    lock(true);show('');setData(undefined)
    try{
      const context=scope??data?.scope
      if(action==='read'&&recovery.current){
        const prior=recovery.current
        const actual=await post({...prior.scope,action:'list'})
        if(controller.signal.aborted)return
        if(actual.unavailable||actual.scope&&scopeKey(actual.scope)!==scopeKey(prior.scope))throw Error()
        const count=compare(prior,actual.tasks)
        const total=prior.terms.length||prior.items.length
        notice=(prior.rejected?'原批量更新已被拒绝。':'')+'原批次已回读，符合预期 '+count+' 项，需核对 '+(total-count)+' 项。未重复提交。'
        recovery.current=null
        paused.current=false
        if(scope){setData(actual);show(notice);return}
        if(page>1){restart(notice+' 已返回第一批核对最新待办。');return}
      }
      if(action!=='read'){
        const terms=batch
        if(!context)throw Error()
        const desired=outcome&&outcomes[outcome]
        const expected={scope:context,terms:action==='add'?terms:[],
          items:targets.map(({id,revision})=>({id,revision})),desired,rejected}
        recovery.current=expected
        let uncertain=false
        try{
          if(action==='add')await post({...scope,action,terms})
          else if(action==='batchReview')await post({...context,action,items:targets.map(({id,revision})=>({id,revision})),outcome})
          else await post({...context,action,id:task?.id,revision:task?.revision,outcome})
        }catch{
          if(controller.signal.aborted)return
          if(accessNotice)throw Error()
          uncertain=true
        }
        // A lost response is not permission to replay a write. Read the exact pair,
        // including completed items which no longer appear in the home inbox.
        if(controller.signal.aborted)return
        expected.rejected=rejected
        const actual=await post({...context,action:'list'})
        if(controller.signal.aborted)return
        if(actual.unavailable||actual.scope&&scopeKey(actual.scope)!==scopeKey(context))throw Error()
        recovery.current=null
        const matched=compare(expected,actual.tasks)
        const total=action==='add'?terms.length:targets.length
        const confirmed=total>0&&matched===total
        notice=!confirmed?'当前记录与提交内容不一致，请核对后再操作。':
          uncertain?'已重新核对，当前记录与提交内容一致，未重复提交。':
          action==='add'?'已重新读取个人待办，已有项不会重复创建。':'已刷新复核进度。'
        if(action==='batchReview'&&(rejected||!confirmed)){
          notice=(rejected?'本次批量更新已被拒绝。':'未能确认整批更新。')+
            '回读原批次，状态和版本符合预期 '+matched+' 项，需重新核对 '+(targets.length-matched)+' 项。未自动重试。'
          mark(new Set())
        }else if(confirmed&&desired)notice+=' 当前状态为'+labels[desired]+'。'
        if(scope){
          if(!controller.signal.aborted){setData(actual);show(notice)}
          return
        }
        // 首页按未完成任务的最新修改时间排序，改变状态后批次可能消失或前移。
        if(controller.signal.aborted)return
        if(page>1){
          restart(notice+' 已返回第一批核对最新待办。')
          return
        }
      }
      const result=await post(scope?{...scope,action:'list'}:{action:'inbox',page})
      if(controller.signal.aborted)return
      if(!scope&&page>1&&!result.unavailable&&!result.tasks.length&&!result.more){
        restart('待办批次已变化，已返回第一批。')
        return
      }
      const next=scope??result.scope
      const samePage=loadedPage.current===page
      loadedPage.current=page
      if(!scope&&key&&!result.unavailable){
        const sameBatch=key===scopeKey(next)
        if(!samePage||!sameBatch)discard()
        if(samePage&&!sameBatch&&next)
          notice+=(notice?' ':'')+'待办顺序已变化，当前显示另一批。已清除原筛选和勾选，请核对日期与版本。'
        if(page>1&&!samePage&&sameBatch)notice='待办顺序已变化，本页与上一页是同一批。请返回第一批核对。'
        if(samePage&&sameBatch&&action==='read'&&!notice&&data&&
          (data.tasks.length!==result.tasks.length||data.completed!==result.completed)){
          notice=data.tasks.length!==result.tasks.length
            ? '本批复核进度已更新，未完成 '+data.tasks.length+' 项 → '+result.tasks.length+' 项。'
            : '已核对数量已更新，请查看本批复核进度。'
        }
      }
      if(action==='read'&&samePage&&checked.size&&!result.unavailable&&next&&key&&
        key===scopeKey(next)){
        const kept=result.tasks.filter(t=>t.status!=='DONE'&&checked.has(t.id+':'+t.revision))
        mark(new Set(kept.map(t=>t.id+':'+t.revision)))
        if(kept.length<checked.size)notice+=(notice?' ':'')+'部分待办已变化，已取消对应勾选，请重新核对。'
      }
      paused.current=false
      setData(result)
      show(restartNotice.current||notice)
      restartNotice.current=''
    }catch{
      if(controller.signal.aborted)return
      const checked=restartNotice.current||notice
      restartNotice.current=''
      discard()
      if(accessNotice){
        recovery.current=null
        paused.current=true
        show(checked?checked+' 暂时无法读取最新列表。'+accessNotice:
          accessNotice+(action==='read'?'':' 本次提交结果待核实，未自动重试。'))
        return
      }
      if(recovery.current){
        paused.current=true
        show('原批次回读中断，请手动核对提交结果。不会重新提交，离开本页将清除回读记录。')
        return
      }
      show(rejected&&!checked?'批量更新已被拒绝，无法核对原批次。请刷新个人待办。':checked?checked+' 暂时无法读取最新列表，请刷新个人待办。':
        action==='read'?'无法读取个人待办，请核对权限和归档。':'提交结果待核实，请刷新个人待办后再操作。')
    }finally{
      if(pending.current===controller){pending.current=null;lock(false)}
    }
  }
  useEffect(()=>{
    if(scope&&recovery.current&&scopeKey(scope)!==scopeKey(recovery.current.scope))recovery.current=null
    if(refresh===0&&recovery.current){
      paused.current=true
      show('归档复核已恢复，请手动核对原批次。未重新提交。')
    }else void run('read')
    const refreshPage=()=>{if(!paused.current&&!document.hidden&&!pending.current)update(n=>n+1)}
    const timer=setInterval(refreshPage,60000)
    window.addEventListener('focus',refreshPage)
    return ()=>{pending.current?.abort();pending.current=null;clearInterval(timer);window.removeEventListener('focus',refreshPage)}
  },[page,refresh])
  return <section aria-label="我的广告差异复核" className="space-y-2 rounded border bg-background p-3 text-sm">
    <div className="flex flex-wrap items-center gap-3"><strong>我的广告差异复核</strong>
      <button type="button" disabled={busy} className="underline" onClick={()=>update(n=>n+1)}>{recovery.current?'重新读取原批次':'刷新个人待办'}</button>
      {recovery.current&&!busy&&<button type="button" className="underline" onClick={()=>{
        recovery.current=null
        update(n=>n+1)
      }}>放弃回读并刷新列表</button>}
      {scope&&picked&&<button type="button" disabled={busy||!batch.length} className="rounded border px-2 py-1 disabled:opacity-50"
        onClick={()=>void run('add')}>{picked.size>100?'加入下一批':'加入我的工作台'}（{batch.length}）</button>}
      {scope&&picked&&picked.size>0&&data&&!data.unavailable&&<span>
        已选 {picked.size} 项 · 已登记 {picked.size-remaining.length} 项 · 待加入 {remaining.length} 项
        {remaining.length>100&&'，每次点击只加入下一批'}
      </span>}
    </div>
    <p>仅登记人工核查进度，不调整广告。{scope?'每批最多 100 条。':'仅显示本人未完成的复核。'}</p>
    {busy&&<p>核对中…</p>}{message&&<p role="status">{message}</p>}
    {scope&&data&&!data.unavailable&&missingTerms.length>0&&<details>
      <summary className="cursor-pointer">原批次未查到登记的搜索词（{missingTerms.length}）</summary>
      <ul className="max-h-48 overflow-auto">{missingTerms.map(term=><li key={term} className="break-all">{term}</li>)}</ul>
    </details>}
    {conflicts&&<aside aria-label="提交差异" className="rounded border p-2">
      目标状态为{labels[conflicts.desired]}，本批有 {unresolved} 项状态或版本待核对。
      {conflicts.ids.size>unresolved&&<span>另有 {conflicts.ids.size-unresolved} 项不在当前列表，请核对原批次。</span>}
      {!!unresolved&&<button type="button" className="ml-2 underline" aria-pressed={onlyDifferences} onClick={()=>{
        discard();mark(new Set());narrow(!onlyDifferences)
      }}>{onlyDifferences?'返回全部待办':'仅看提交差异'}</button>}
    </aside>}
    {data?.scope&&<p>{data.name} · 美西 {data.scope.day} · {data.scope.digest.slice(0,12)} 对比 {data.scope.base.slice(0,12)}</p>}
    {progress&&<section aria-label="本批复核进度" className="space-y-1 rounded bg-muted p-2">
      <p>本批未完成 {progress.remaining} 项{progress.total!==null&&<> · 已核对 {progress.done} / {progress.total} 项</>}</p>
      {progress.total!==null&&progress.total>0&&<progress className="w-full" aria-label="本批已核对" max={progress.total} value={progress.done}/>}
      <div className="flex flex-wrap gap-3">
        {(['BLOCKED','TODO','ACTIVE'] as const).map(code=><button type="button" key={code}
          disabled={!progress.counts[code]} aria-pressed={status===code&&!query&&!onlyDifferences}
          className="underline disabled:no-underline aria-pressed:font-semibold" onClick={()=>{
            const clear=status===code&&!query&&!onlyDifferences
            discard();mark(new Set());narrow(false);filter(clear?'':code)
          }}>{labels[code]} {progress.counts[code]} 项</button>)}
      </div>
    </section>}
    {data?.unavailable&&<p role="status">本批来源或权限无法核实，已隐藏内容。可切换到其他批次。</p>}
    {data&&!data.unavailable&&!data.tasks.length&&<p>当前没有匹配的复核待办。</p>}
    {data&&!data.unavailable&&data.tasks.length>0&&<div className="flex flex-wrap items-center gap-2">
      <input type="search" className="rounded border p-1" aria-label="搜索已登记复核词" placeholder="搜索已登记复核词"
        value={query} onChange={e=>search(e.target.value)}/>
      <select className="rounded border p-1" aria-label="个人复核状态" value={status} onChange={e=>filter(e.target.value)}>
        <option value="">全部状态</option>
        {Object.entries(labels).filter(([code])=>scope||code!=='DONE').map(([code,label])=>
          <option key={code} value={code}>{label}（{data.tasks.filter(t=>t.status===code).length}）</option>)}
      </select>
      <span>本批匹配 {visible.length} / {data.tasks.length} 项</span>
      {(query||status)&&<button type="button" className="underline" onClick={()=>{filter('');search('')}}>清除个人待办筛选</button>}
    </div>}
    {eligible.length>1&&<div className="flex flex-wrap items-center gap-2">
      {eligible.length<=100?<label><input type="checkbox" checked={selected.length===eligible.length}
        onChange={e=>e.target.checked?selectRange(0):mark(new Set())}/>
        勾选本批未完成项（最多 100 项）</label>:<>
        <label>替换当前勾选 <select className="rounded border p-1" value="" onChange={e=>{if(e.target.value)selectRange(Number(e.target.value))}}>
          <option value="">按筛选后的未完成项分段</option>
          {Array.from({length:Math.ceil(eligible.length/100)},(_,i)=><option key={i} value={i*100}>
            第 {i*100+1}–{Math.min((i+1)*100,eligible.length)} 项</option>)}
        </select></label>
        <button type="button" className="underline" disabled={!selected.length} onClick={()=>mark(new Set())}>清空复核勾选</button>
      </>}
      <span>已勾选 {selected.length} 项</span>
      {(Object.keys(outcomes) as Outcome[]).map(v=><button type="button" key={v} className="rounded border px-2 disabled:opacity-50"
        disabled={busy||!selected.some(t=>t.status!==outcomes[v])} onClick={()=>void run('batchReview',undefined,v)}>批量{v}</button>)}
    </div>}
    <div ref={list} onScroll={remember} aria-label="已登记复核列表" className="max-h-72 divide-y overflow-auto">{visible.map(t=><div key={t.id} className="flex flex-wrap gap-2 py-2">
      {eligible.length>1&&t.status!=='DONE'&&<input type="checkbox" aria-label={'勾选个人待办 '+t.term}
        checked={checked.has(t.id+':'+t.revision)} disabled={selected.length>=100&&!checked.has(t.id+':'+t.revision)}
        onChange={e=>{const ids=new Set(checked),token=t.id+':'+t.revision;if(e.target.checked)ids.add(token);else ids.delete(token);mark(ids)}}/>}
      <b className="break-all">{t.term}</b>
      {conflicts?.ids.has(t.id)&&<span className="font-medium">待核对 · 当前版本 {t.revision} · 目标{labels[conflicts.desired]}</span>}<span>{t.task}</span><span>{labels[t.status]}</span>
      {t.status!=='DONE'&&(Object.keys(outcomes) as Outcome[]).map(v=><button type="button" key={v} className="rounded border px-2 disabled:opacity-50" disabled={busy||outcomes[v]===t.status}
        aria-pressed={outcomes[v]===t.status} onClick={()=>void run('review',t,v)}>{v}</button>)}
    </div>)}</div>
    {!scope&&<div className="flex gap-3"><span>第 {page} 批</span>{page>1&&!recovery.current&&<button disabled={busy} onClick={()=>go(page-1)}>上一批复核</button>}
      {page>1&&!recovery.current&&<button disabled={busy} onClick={()=>go(1)}>返回第一批</button>}
      {data?.more&&page<500&&<button disabled={busy} onClick={()=>go(page+1)}>下一批复核</button>}</div>}
  </section>
}

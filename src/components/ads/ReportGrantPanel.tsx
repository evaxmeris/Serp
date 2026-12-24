'use client'
import {useRef,useState} from 'react'

type RequestGrant={action:'REQUEST';id:string;accountId:string;approver:string;startsAt:string;expiresAt:string}
type Decision={action:'APPROVE'|'REJECT'|'REVOKE';id:string;digest:string}
type Grant={id:string;digest:string;state:'pending'|'approved'|'rejected'|'revoked';executor:string;approver:string;startsAt:string;expiresAt:string;canReview:boolean}
type Inbox={scope:string;people:{id:string;name:string}[];grants:Grant[]}
const labels={pending:'待审批',approved:'已批准',rejected:'已拒绝',revoked:'已撤销'}
const actions={APPROVE:'批准',REJECT:'拒绝',REVOKE:'撤销'}
const endpoint='/api/v1/ads/report-grants'

export function ReportGrantPanel({accountId,onDecision}:{accountId:string;onDecision?:()=>void}){
  const [inbox,setInbox]=useState<Inbox>()
  const [busy,setBusy]=useState(false)
  const [message,setMessage]=useState('')
  const [approver,choose]=useState('')
  const [days,setDays]=useState(1)
  const [retry,setRetry]=useState<RequestGrant|null>(null)
  const pending=useRef<RequestGrant|null>(null)
  const scope=useRef('')
  function track(id?:string){
    if(!scope.current)return
    try{
      if(id)sessionStorage.setItem(scope.current,id)
      else sessionStorage.removeItem(scope.current)
    }catch{/* 浏览器禁用存储时保留页内核对。 */}
  }
  const submitting=useRef(false)
  const overlap=inbox?.grants.some(g=>!g.canReview&&['pending','approved'].includes(g.state)&&
    Date.parse(g.expiresAt)>Date.now()&&Date.parse(g.startsAt)<Date.now()+days*86400000)
  async function update(command?:RequestGrant|Decision){
    if(submitting.current)return
    submitting.current=true
    setRetry(null)
    setBusy(true)
    setMessage('')
    let saved=false
    try{
      if(command){
        if(command.action==='REQUEST'){pending.current=command;track(command.id)}
        try{
          const res=await fetch(endpoint,{method:'POST',signal:AbortSignal.timeout(15000),
            headers:{'Content-Type':'application/json'},body:JSON.stringify(command)})
          if(res.ok){
            saved=true
            if(command.action==='REQUEST')track()
            pending.current=null
          }else if(command.action!=='REQUEST')throw Error()
        }catch(error){
          if(command.action!=='REQUEST')throw error
        }
      }
      // 响应丢失后只能按原编号核对，不能换号重发。
      const original=pending.current
      if(original){
        const check=await fetch(endpoint+'?id='+encodeURIComponent(original.id),{cache:'no-store',signal:AbortSignal.timeout(10000)})
        if(check.status===404)setRetry(original)
        if(!check.ok)throw Error()
        const {data}=await check.json()
        if(data.accountId!==accountId||data.approver!==original.approver||
          data.startsAt!==original.startsAt||data.expiresAt!==original.expiresAt)throw Error()
        pending.current=null
        track()
        setMessage('已按原编号核实申请，请查看最新状态。')
      }
      const response=await fetch(endpoint+'?inboxFor='+encodeURIComponent(accountId),{cache:'no-store',signal:AbortSignal.timeout(10000)})
      if(!response.ok)throw Error()
      const data:Inbox=await response.json()
      scope.current='ads.grant.pending.'+data.scope
      let previous:string|null=null
      try{previous=sessionStorage.getItem(scope.current)}catch{}
      if(previous&&/^[a-f0-9-]{36}$/i.test(previous)){
        let found=data.grants.find(g=>g.id===previous&&!g.canReview)
        if(!found){
          const response=await fetch(endpoint+'?id='+encodeURIComponent(previous),{cache:'no-store',signal:AbortSignal.timeout(10000)})
          if(response.ok){
            const detail=await response.json()
            if(detail.isExecutor===true&&detail.data?.accountId===accountId)found=detail.data
          }
        }
        if(found){
          track()
          setMessage('原申请已核实，当前状态为'+labels[found.state]+'。')
        }else{
          setMessage('上次申请尚未在清单中核实，请先核对编号 '+previous+'。')
        }
      }
      setInbox(data)
      choose('')
      if(saved)setMessage('委托已更新。请核对调度状态。')
    }catch{
      setInbox(undefined)
      setMessage(pending.current?'申请结果待核实，请重新加载核对原编号。':saved?'已保存，清单读取失败。请重新加载。':'无法确认委托状态，请重新加载并核对权限及版本。')
     }finally{
      submitting.current=false
      setBusy(false)
      if(command&&command.action!=='REQUEST')onDecision?.()
    }
  }
  return <details className="w-full" onToggle={e=>{if(e.currentTarget.open&&!inbox&&!busy)void update()}}>
    <summary className="cursor-pointer rounded-md bg-muted px-3 py-2 font-medium">
      <span>管理归档委托</span>
      <span className="ml-3 text-primary underline">选择独立审批人或查看申请</span>
    </summary>
    <p className="my-2 text-muted-foreground">仅允许读取本账户的美国站商品推广搜索词报告并归档。批准后仍需配置调度，不会调整广告。</p>
    <button disabled={busy} className="underline" onClick={()=>update()}>重新加载委托</button>
    <span role="status" className="ml-2 break-all">{busy?'处理中…':message}</span>
    {retry&&<div className="break-all py-2">未查到原申请 {retry.id}。
      <button className="underline" disabled={busy} onClick={()=>update(retry)}>使用原编号重试</button>
      <button className="ml-3 underline" disabled={busy} onClick={()=>{
        if(window.confirm('停止核对不会撤销已提交的申请，确认返回清单核对吗？')){
          pending.current=null
          void update()
        }
      }}>返回清单</button>
    </div>}
    {inbox&&<fieldset disabled={busy} className="min-w-0 space-y-3 py-3">
      {overlap&&<p className="text-amber-700">已有申请覆盖部分或全部时段，请先核对下方委托。</p>}
      {inbox.people.length?<div className="flex flex-wrap items-center gap-2">
        <label className="flex flex-wrap items-center gap-2">独立审批人<select aria-label="独立审批人" className="max-w-full rounded border bg-background p-2" value={approver} onChange={e=>choose(e.target.value)}>
          <option value="">选择独立审批人</option>
          {inbox.people.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
        </select></label>
        <select aria-label="委托有效期" className="rounded border bg-background p-2" value={days} onChange={e=>setDays(Number(e.target.value))}>
          {[1,3,7].map(n=><option key={n} value={n}>从现在起 {n} 天</option>)}
        </select>
        <button disabled={!approver} className="rounded bg-primary px-3 py-2 text-primary-foreground disabled:opacity-50" onClick={()=>{
          if(overlap&&!window.confirm('该账户已有时段重叠的申请，仍要另行提交吗？'))return
          const now=Date.now()
          void update({action:'REQUEST',id:crypto.randomUUID(),accountId,approver,startsAt:new Date(now).toISOString(),expiresAt:new Date(now+days*86400000).toISOString()})
        }}>提交申请</button>
      </div>:<p>暂无其他具备查看及管理权限的审批人。</p>}
      <p>我参与的最近 20 项委托及更早的有效委托</p>
      {!inbox.grants.length&&<p>暂无委托</p>}
      {inbox.grants.map(g=>{
        const expired=Date.parse(g.expiresAt)<=Date.now()
        const choices:(keyof typeof actions)[]=g.state==='pending'&&g.canReview?(expired?['REJECT']:['APPROVE','REJECT']):
          g.state==='pending'||g.state==='approved'?['REVOKE']:[]
        return <article className="space-y-1 border-t pt-2" key={g.id}>
          <strong>{labels[g.state]}{expired?' · 已过期':''}</strong>
          <p>申请人 {g.executor} · 审批人 {g.approver}</p>
          <p>{new Date(g.startsAt).toLocaleString()} 至 {new Date(g.expiresAt).toLocaleString()}</p>
          <p className="break-all text-xs text-muted-foreground">编号 {g.id}</p>
          {choices.map(action=><button className="mr-2 rounded border px-3 py-1" key={action} onClick={()=>{
            if(window.confirm('确认'+actions[action]+'这项搜索词归档委托？'))void update({id:g.id,digest:g.digest,action})
          }}>{actions[action]}</button>)}
        </article>
      })}
    </fieldset>}
  </details>
}

'use client'
import {useEffect,useState,useRef} from 'react'
type Card={card_id:string;topic:string;summary:string;version:number;citation:string}
import {previewLabels,type Queue} from '@/lib/knowledge-queue'
async function read<T>(payload:object):Promise<T>{
  const r=await fetch('/api/v1/knowledge',{method:'POST',cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)})
  if(!r.ok)throw Error(r.status===401?'请重新登录 ERP':r.status===403?'当前账号无权访问工作台':'知识服务暂不可用，请稍后重试')
  return r.json()
}
export default function KnowledgePage(){
  const [status,setStatus]=useState('正在连接知识服务…')
  const [query,setQuery]=useState('')
  const [items,setItems]=useState<Card[]>([])
  const [message,setMessage]=useState('')
  const sequence=useRef(0)
  useEffect(()=>{
    let active=true
    read<{counts:{published:number}}>({action:'status'}).then(r=>{if(active)setStatus('公开知识 · '+r.counts.published+' 张已发布')})
      .catch(e=>{if(active)setStatus(e.message)})
    return ()=>{active=false;sequence.current++}
  },[])
  async function search(card?:Card){
    const n=++sequence.current
    setItems([]);setMessage('正在核对可见版本…')
    try{
      const results=card?[(await read<{item:Card|null}>({action:'resolve',id:card.card_id,citation:card.citation})).item].filter((c):c is Card=>!!c)
        :(await read<{items:Card[]}>({action:'search',query:query.trim()})).items
      if(n!==sequence.current)return
      setItems(results)
      setMessage(card?(results.length?'已核对当前发布版本':'该版本已变更或不可访问'):'找到 '+results.length+' 条，最多显示 25 条')
    }catch(e){if(n===sequence.current)setMessage(e instanceof Error?e.message:'查询失败')}
  }
  return <div className="erp-page pb-8 space-y-6">
    <header><h1 className="text-2xl font-semibold">企业知识中心</h1><p role="status" className="text-sm text-muted-foreground">{status}</p></header>
    <section className="rounded-xl border p-5 bg-card space-y-3">
      <h2 className="font-semibold">搜索已发布知识</h2>
      <form className="flex gap-2" onSubmit={e=>{e.preventDefault();if(query.trim())void search()}}>
        <input className="min-w-0 grow rounded-lg border px-3 py-2 bg-background" aria-label="知识关键词" placeholder="搜索主题、摘要或 SOP" maxLength={120} value={query} onChange={e=>setQuery(e.target.value)}/>
        <button disabled={!query.trim()} className="rounded-lg px-4 bg-primary text-primary-foreground disabled:opacity-50">搜索</button>
      </form>
      <p role="status" className="text-sm">{message}</p>
      {items.map(c=><article key={c.card_id} className="border-t pt-4 break-words space-y-2">
        <h3 className="font-medium">{c.topic} · 版本 {c.version}</h3><p>{c.summary}</p>
        <button className="text-sm underline" onClick={()=>search(c)}>重新核对引用</button>
      </article>)}
    </section>
    <ReviewQueue/>
  </div>
}

// 隐藏页面立即清空私有清单，再次可见时重新核验。并发请求仅接受最后一次响应。
function ReviewQueue(){
  const [queue,setQueue]=useState<Queue|null>(null)
  const [error,setError]=useState('')
  const [filter,setFilter]=useState('')
  const [queueQuery,setQueueQuery]=useState('')
  const [excerpt,setExcerpt]=useState<{id:string;text?:string;message?:string}|null>(null)
  const pending=useRef<AbortController|null>(null)
  const [check,setCheck]=useState('')
  const [picked,pick]=useState(new Set<string>())
  function resetSelection(){dismiss();pick(new Set())}
  const expiry=useRef<ReturnType<typeof setTimeout>|null>(null)
  function dismiss(){
    setCheck('')
    pending.current?.abort()
    pending.current=null
    if(expiry.current!==null)clearTimeout(expiry.current)
    setExcerpt(null)
  }
  async function inspect(card_id:string,version:number,index:number){
    dismiss()
    const request=new AbortController()
    pending.current=request
    setExcerpt({id:card_id,message:'正在核验原件授权…'})
    const start=performance.now()
    try{
      const response=await fetch('/api/v1/knowledge',{method:'POST',cache:'no-store',redirect:'error',
        signal:AbortSignal.any([request.signal,AbortSignal.timeout(10000)]),
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action:'reviewExcerpt',card_id,version,index,cursor:pages.at(-1)})})
      if(!request.signal.aborted&&(response.status===401||response.status===403)){
        dismiss()
        setQueue(null);setQueueQuery('');setFilter('')
        setError('登录或原件授权未通过，已隐藏审核列表。请重新核验权限。')
        return
      }
      if(!response.ok)throw Error()
      const item=await response.json()
      const remaining=Math.min(item.expiresAt-Date.now(),item.ttlMs-(performance.now()-start))
      if(item.card_id!==card_id||item.version!==version||typeof item.text!=='string'||!item.text.trim()||
        item.text.length>30000||!Number.isFinite(remaining)||remaining<=0||remaining>30000)throw Error()
      if(request.signal.aborted||document.hidden)return
      setExcerpt({id:card_id,text:item.text})
      expiry.current=setTimeout(dismiss,remaining)
    }catch{
      if(!request.signal.aborted&&!document.hidden)setExcerpt({id:card_id,message:'原件暂不可用，请重新核验权限。'})
    }
  }
  const [pages,setPages]=useState<string[]>([])
  function navigate(next:string[]){
    resetSelection()
    setQueue(null)
    setPages(next)
  }
  const [revision,refresh]=useState(0)
  useEffect(()=>{
    let seq=0
    function clear(){seq++;resetSelection();setQueueQuery('');setQueue(null);setError('')}
    async function reload(){
      clear()
      if(document.hidden)return
      const current=seq
      try{
        const data=await read<Queue>({action:'queue',cursor:pages.at(-1)})
        if(current===seq&&!document.hidden){
          if(pages.length&&(!('items' in data)||data.offset!==pages.length*25))setQueue({available:false})
          else setQueue(data)
        }
      }catch(e){if(current===seq)setError(e instanceof Error?e.message:'读取失败')}
    }
    void reload()
    const timer=setInterval(reload,60000)
    document.addEventListener('visibilitychange',reload)
    window.addEventListener('pagehide',clear)
    window.addEventListener('pageshow',reload)
    return ()=>{
      seq++;dismiss();clearInterval(timer)
      document.removeEventListener('visibilitychange',reload)
      window.removeEventListener('pagehide',clear)
      window.removeEventListener('pageshow',reload)
    }
  },[revision,pages])
  const preview=queue?.available&&'items' in queue?queue:null
  const needle=queueQuery.trim().toLowerCase()
  const rows=preview?.items.filter(c=>(!filter||c.status===filter)&&
    (!needle||c.topic.toLowerCase().includes(needle)||c.card_id.toLowerCase().includes(needle)))??[]
  const candidates=rows.filter(c=>c.status==='pending_review')
  const cards=candidates.filter(c=>picked.has(c.card_id)).map(c=>({
    index:preview!.items.indexOf(c),card_id:c.card_id,version:c.version
  }))
  async function preflight(target:'verified'|'disputed'){
    if(!cards.length)return
    dismiss()
    const request=new AbortController()
    pending.current=request
    setCheck('正在核对本批独立授权…')
    try{
      const res=await fetch('/api/v1/knowledge',{method:'POST',cache:'no-store',redirect:'error',
        headers:{'Content-Type':'application/json'},signal:AbortSignal.any([request.signal,AbortSignal.timeout(10000)]),
        body:JSON.stringify({action:'reviewPreflight',cursor:pages.at(-1),target,cards})})
      if(!res.ok)throw Error()
      const result=await res.json()
      if(request.signal.aborted||document.hidden)return
      if(result.preflightOnly!==true||result.target!==target||result.count!==cards.length)throw Error()
      setCheck(`本次核验时，${cards.length} 张卡片均有「${target==='verified'?'通过':'存疑'}」授权。未提交审核，执行时须重新核验。`)
      expiry.current=setTimeout(dismiss,15000)
    }catch{
      if(request.signal.aborted||document.hidden)return
      resetSelection();setQueue(null);setQueueQuery('');setFilter('')
      setError('未能确认整批授权或卡片版本，未提交审核。请重新核验权限。')
    }
  }
  return <section className="space-y-4 rounded-xl border bg-card p-5">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="font-semibold">知识审核队列</h2>
      <button className="rounded-lg border px-3 py-1.5 text-sm" onClick={()=>{navigate([]);refresh(n=>n+1)}}>重新核验权限</button>
    </header>
    {!queue?<p role="status">{error||'正在核对授权…'}</p>:!queue.available?
      <p role="status">{pages.length?'队列已变化或授权失效，已隐藏旧卡片。请重新核验权限并从首页查看。':'当前会话未获得审核队列授权，私有卡片已隐藏。'}</p>:<>
        <div className="grid grid-cols-2 gap-3">
          <div className="rounded-lg bg-muted p-3 text-sm">收件 <strong className="block text-xl">{queue.inbox}</strong></div>
          <div className="rounded-lg bg-muted p-3 text-sm">待核验 <strong className="block text-xl">{queue.pending}</strong></div>
        </div>
        {!preview?<p>当前仅可查看统计，尚未获得逐卡预览权限。</p>:<>
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <p>{preview.offset||preview.nextCursor?`第 ${pages.length+1} 页，共 ${preview.inbox+preview.pending} 张，筛选限本页`:preview.more?'仅显示前 25 张，筛选限本页':'已展示全部获授权卡片'} · 本页匹配 {rows.length} 张</p>
            <input type="search" aria-label="筛选本页知识卡片" placeholder="本页标题或卡片编号" autoComplete="off"
              className="min-w-0 max-w-full rounded border bg-background p-2" value={queueQuery} maxLength={120}
              onChange={e=>{resetSelection();setQueueQuery(e.target.value)}}/>
            <select aria-label="筛选审核状态"  className="rounded border bg-background p-2" value={filter} onChange={e=>{resetSelection();setFilter(e.target.value)}}>
              <option value="">全部状态</option><option value="pending_review">待核验</option><option value="inbox">收件</option>
            </select>
          </div>
          {!!candidates.length&&<div className="flex flex-wrap items-center gap-3 text-sm">
            <label><input type="checkbox" autoComplete="off" checked={cards.length===candidates.length}
              onChange={e=>{dismiss();pick(new Set(e.target.checked?candidates.map(c=>c.card_id):[]))}}/> 全选本页筛选内待核验卡片</label>
            <span>已选 {cards.length} / {candidates.length} 张，仅检查权限。</span>
            <button disabled={!cards.length} className="rounded border p-2 disabled:opacity-50" onClick={()=>preflight('verified')}>核对通过权限</button>
            <button disabled={!cards.length} className="rounded border p-2 disabled:opacity-50" onClick={()=>preflight('disputed')}>核对存疑权限</button>
            {check&&<p role="status">{check}</p>}
          </div>}
          {!rows.length&&preview.items.length>0&&<p role="status">本页没有匹配的卡片。<button className="underline" onClick={()=>{resetSelection();setFilter('');setQueueQuery('')}}>清除本页筛选</button></p>}
          <ul className="divide-y">{rows.map(c=><li key={c.card_id} className="flex items-start justify-between gap-3 py-3">
            {c.status==='pending_review'&&<input type="checkbox" className="mt-1" autoComplete="off"
              aria-label={'勾选待核验卡片 '+c.topic+' '+c.card_id.slice(0,8)} checked={picked.has(c.card_id)}
              onChange={e=>{dismiss();const next=new Set(picked);if(e.target.checked)next.add(c.card_id);else next.delete(c.card_id);pick(next)}}/>}
            <div className="min-w-0 break-all"><h3>{c.topic}</h3><p className="text-xs text-muted-foreground">{c.card_id} · 版本 {c.version}</p>
              {c.excerptEnabled&&c.previewHint==='eligible'&&c.status==='pending_review'&&
                (excerpt?.id===c.card_id?<div className="mt-2 rounded border p-2">
                  <button type="button" className="underline" onClick={dismiss}>关闭原件节选</button>
                  {excerpt.text?<pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all text-sm">{excerpt.text}</pre>:<p role="status">{excerpt.message}</p>}
                </div>:<button type="button" className="underline" onClick={()=>inspect(c.card_id,c.version,preview.items.indexOf(c))}>查看原件节选（记录访问）</button>)}
              {c.previewHint&&<p className="mt-1 text-sm text-muted-foreground">{previewLabels[c.previewHint]}</p>}
            </div>
            <span className="shrink-0 rounded bg-muted px-2 py-1 text-xs">{c.status==='inbox'?'收件':'待核验'}</span>
          </li>)}</ul>
          {(pages.length>0||preview.nextCursor)&&<nav aria-label="审核队列翻页" className="flex justify-end gap-3">
            <button className="rounded border px-3 py-2 disabled:opacity-50" disabled={!pages.length} onClick={()=>navigate(pages.slice(0,-1))}>上一页</button>
            <button className="rounded border px-3 py-2 disabled:opacity-50" disabled={!preview.nextCursor} onClick={()=>preview.nextCursor&&navigate([...pages,preview.nextCursor])}>下一页</button>
          </nav>}
        </>}
      </>}
    <p className="text-sm text-muted-foreground">本页只读。核对原件后才能作出审核决定，审核通过仍需独立发布。</p>
  </section>
}

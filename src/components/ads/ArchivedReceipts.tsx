'use client'

import {useEffect,useLayoutEffect,useId,useRef,useState} from 'react'
import {useQuery} from '@tanstack/react-query'
import {TermPerformanceFilter} from './TermPerformanceFilter'
import type {PerformanceFilter} from '@/lib/ads/term-review'
import {ReportUpdates,ReportPager,reportOwnerLabel} from './shared'
import {useAdsReports} from '@/hooks/use-ads'
import {termMoney,termRates,signal,conversionLabel,selectedTermSummary} from '@/lib/ads/term-insights'
import {receiptSorts,type ReceiptSort,receiptFilters,decisions,reviewHint,reviewDifference} from '@/lib/ads/term-review'
import type {readTermReceipts} from '@/lib/ads/term-receipt'

type Result=Awaited<ReturnType<typeof readTermReceipts>>
const field='rounded-md border bg-background p-2 disabled:opacity-50'

export function ArchivedReceipts({accountId,accountVersion,onSelectionChange}:{onSelectionChange?:(value:boolean)=>void;accountId:string;accountVersion?:string}){
  const [pending,setPending]=useState(false)
  useLayoutEffect(()=>{onSelectionChange?.(pending)},[pending,onSelectionChange])
  const maySwitch=()=>!pending||window.confirm('切换报告将清空已勾选的回执。若正在登记，请返回原报告核对结果。确认切换？')
  const [page,setPage]=useState(1)
  const [accessLost,setAccessLost]=useState(false)
  const reports=useAdsReports({page,accountId,source:'API',reportType:'SEARCH_TERM',limit:100},{accountVersion})
  const [id,setId]=useState('')
  const [lostReason,setLostReason]=useState('')
  const options=(reports.data?.items??[]).filter(r=>r.accountId===accountId&&r.source==='API'&&r.reportType==='SEARCH_TERM')
  const listed=options.find(r=>r.id===id)
  const displaced=!!id&&reports.isSuccess&&!listed
  const original=useAdsReports({accountId,reportId:id||undefined,source:'API',reportType:'SEARCH_TERM',limit:1},
    {accountVersion,enabled:displaced})
  const locating=displaced&&original.isFetching
  const candidate=displaced&&original.isSuccess&&!locating&&original.data.items.length===1?
    original.data.items.find(r=>r.id===id&&r.accountId===accountId&&r.source==='API'&&r.reportType==='SEARCH_TERM'):undefined
  const restored=candidate?.binding==='mismatch'?undefined:candidate
  const mismatch=listed?.binding==='mismatch'||candidate?.binding==='mismatch'
  useLayoutEffect(()=>{
    if(!id||reports.isFetching||!reports.isSuccess||locating)return
    if(!mismatch&&(!displaced||!original.isSuccess||restored))return
    setLostReason(mismatch?'原归档与当前广告账户绑定不符，已取消选择。':'未找到原归档，已取消选择。请重新选择报告。')
    setId('')
    setPending(false)
  },[id,mismatch,reports.isFetching,reports.isSuccess,displaced,original.isSuccess,locating,restored])
  const [priorReport,setPriorReport]=useState<string|null>(null)
  const current=listed?.binding==='mismatch'?undefined:listed??restored
  const reportKey=JSON.stringify([accountId,accountVersion,id])
  useLayoutEffect(()=>{
    if(current&&!reports.isError)setPriorReport(reportKey)
    else if(!locating||reports.isError)setPriorReport(null)
  },[reportKey,current,locating,reports.isError])
  if(accessLost)return <div role="alert">广告账户或权限已变化，已关闭复核内容。<button type="button" className="underline" onClick={()=>window.location.reload()}>重新加载账户</button></div>
  if(reports.isError)return <button onClick={()=>reports.refetch()}>归档读取失败，点击重试</button>
  if(reports.isLoading)return null
  return <section className="space-y-3 text-sm">
    <ReportUpdates page={page} onBlocked={()=>{setPending(false);setAccessLost(true)}} apiOnly accountId={accountId} accountVersion={accountVersion} firstId={options[0]?.id} refresh={()=>reports.refetch()}/>
    {lostReason&&<p role="alert">{lostReason}</p>}
    {displaced&&original.isError&&!locating?
      <button className={field} onClick={()=>original.refetch()}>核对原归档失败，重新核对原版本</button>:
      id&&!listed&&<p role="status">{locating?'正在核对原归档…':restored?'原归档已移出本页，仍按原版本复核。':'原归档已不可用，请重新选择。'}</p>}
    <ReportPager label="归档历史"  page={page} pages={reports.data?.pagination.totalPages??0} change={n=>{if(maySwitch()){setLostReason('');setId('');setPage(n)}}}/>
    <label>平台归档复核
      <select className={field+' ml-2 max-w-full'} value={current?.id??''} onChange={e=>{if(maySwitch()){setLostReason('');setId(e.target.value)}}}>
        <option value="">选择已归档报告</option>
        {restored&&<option value={id}>原版本 · {reportOwnerLabel(restored)} · {restored.originalName}</option>}
        {options.map(r=><option key={r.id} disabled={r.binding==='mismatch'} value={r.id}>{reportOwnerLabel(r)} · {r.originalName} · {new Date(r.createdAt).toLocaleString()}</option>)}
      </select>
    </label>
    <div hidden={locating}>
      {(current||(locating&&priorReport===reportKey))&&<ReceiptList locating={locating} onSelectionChange={setPending} key={reportKey} accountId={accountId} reportId={id}/>}
    </div>
  </section>
}

export function ReceiptList({accountId,reportId,group:fixedGroup,initialTerm='',locating=false,onSelectionChange}:{locating?:boolean;onSelectionChange?:(value:boolean)=>void;initialTerm?:string;group?:number;accountId:string;reportId:string}){
  const [chosenGroup,setChosenGroup]=useState<number>()
  const group=fixedGroup??chosenGroup
  const filters=receiptFilters
  const [filter,setFilter]=useState<keyof typeof filters>('all')
  const [query,setQuery]=useState(initialTerm)
  const [draft,setDraft]=useState(initialTerm)
  const [exact,setExact]=useState(!!initialTerm)
  const [draftExact,setDraftExact]=useState(!!initialTerm)
  const changed=draft.trim()!==query||draftExact!==exact
  function changeScope(){
    if(selected.length&&!window.confirm('切换范围将清空已勾选的 '+selected.length+' 项回执，确认继续？'))return false
    setSelected([])
    setMessage('')
    return true
  }
  function applyQuery(){
    if(!draftExact&&draft.trim().length>120)return
    if((!changed&&page===1)||!changeScope())return
    setExact(draftExact&&!!draft.trim());setDraftExact(draftExact&&!!draft.trim());setQuery(draft.trim());setPage(1)
  }
  const [byDecision,setByDecision]=useState('')
  const [byOutcome,setByOutcome]=useState('')
  function refine(d:string,o:string){
    if(!changeScope())return false
    setByDecision(d);setByOutcome(o);setPage(1)
    if(filter==='pending')setFilter('all')
    return true
  }
  const [page,setPage]=useState(1)
  const [selected,setSelected]=useState<number[]>([])
  const hasSelection=selected.length>0
  useLayoutEffect(()=>{
    onSelectionChange?.(hasSelection)
    return ()=>onSelectionChange?.(false)
  },[hasSelection,onSelectionChange])
  const [decision,setDecision]=useState<string>(decisions[0])
  const [outcome,setOutcome]=useState('保留观察')
  const [target,setTarget]=useState('')
  const [minimum,setMinimum]=useState('')
  const [confirmed,confirmWindow]=useState(false)
  const [busy,setBusy]=useState(false)
  const [message,setMessage]=useState('')
  async function call(command:object,signal?:AbortSignal){
    const res=await fetch('/api/v1/ads/term-receipts',{method:'POST',cache:'no-store',signal,
      headers:{'Content-Type':'application/json'},body:JSON.stringify({accountId,reportId,group,...command})})
    if(res.status===401)throw Error('登录已过期，请重新登录')
    if(res.status===403)throw Error('无法访问当前账户回执，请核对复核权限')
    if(res.status>=500)throw Error('回执服务暂时不可用')
    if(res.status===412)throw Error('同期报告版本已变化')
    if(res.status===422)throw Error('尚无同版本可信归档，可先在在线报告导出草稿，归档后再登记')
    if(!res.ok)throw Error(res.status===404?'归档登记未启用':'请核对权限、报告或已有回执')
    return (await res.json()).data
  }
  const [performance,setPerformance]=useState<PerformanceFilter>({})
  const [sort,setSort]=useState<ReceiptSort>(receiptSorts[0])
  const search={exact:exact||undefined,performance,sort,filter,query:query||undefined,decision:byDecision||undefined,outcome:byOutcome||undefined}
  // 同一报告可同时从在线分析和归档打开。每次打开独立核验，禁止借用另一个视图的响应。
  const view=useId()
  const [visibility,setVisibility]=useState({hidden:false,revision:0})
  const q=useQuery<Result>({enabled:!visibility.hidden,refetchOnWindowFocus:false,queryKey:['term-receipts',view,visibility.revision,accountId,reportId,group,page,filter,byDecision,byOutcome,query,exact,sort,performance],gcTime:0,staleTime:0,refetchOnMount:'always',retry:false,
    queryFn:async({signal})=>{
      const timeout=new AbortController()
      const timer=setTimeout(()=>timeout.abort(),30000)
      try{
        return await call({action:'READ',page,...search},AbortSignal.any([signal,timeout.signal]))
      }catch(error){
        if(timeout.signal.aborted&&!signal.aborted)throw Error('读取回执超时')
        throw error
      }finally{clearTimeout(timer)}
    }})
  useEffect(()=>{
    if(q.isError){
      setSelected([])
      setMessage('')
      confirmWindow(false)
    }
  },[q.isError])
  const [readbackFailed,setReadbackFailed]=useState(false)
  const submittedVersion=useRef<string|undefined>(undefined)
  function checkReadback(fresh:Result){
    if(submittedVersion.current&&submittedVersion.current!==fresh.sourceVersion){
      setSelected([])
      confirmWindow(false)
      setMessage('回读时同期报告版本已变化，请核对原版本回执，避免重复处理。')
    }
    submittedVersion.current=undefined
    setReadbackFailed(false)
  }
  const activeRead=useRef<symbol|null>(null)
  useLayoutEffect(()=>()=>{activeRead.current=null},[accountId,reportId,group,page,filter,byDecision,byOutcome,query,exact,sort,performance])
  const submission=useRef<AbortController|null>(null)
  useEffect(()=>()=>{submission.current?.abort();submission.current=null},[accountId,reportId,group,page,filter,byDecision,byOutcome,query,exact,sort,performance])
  const exportRequest=useRef<AbortController|null>(null)
  useLayoutEffect(()=>()=>{exportRequest.current?.abort();exportRequest.current=null},[accountId,reportId,group,sort,performance])
  useLayoutEffect(()=>{
    if(!locating||!exportRequest.current)return
    exportRequest.current.abort()
    exportRequest.current=null
    setBusy(false)
    setMessage('原归档已移出列表，已取消导出。请核对报告版本后重新导出。')
  },[locating])
  const previousVersion=useRef<string|undefined>(undefined)
  const returning=useRef(false)
  const interrupted=useRef(false)
  useLayoutEffect(()=>{
    if(!q.isSuccess||q.isFetching||visibility.hidden)return
    if(returning.current&&(!q.data.version||previousVersion.current!==q.data.version)){
      setSelected([])
      confirmWindow(false)
    }
    if(returning.current&&submittedVersion.current&&submittedVersion.current!==q.data.sourceVersion){
      checkReadback(q.data)
    }else if(returning.current&&interrupted.current){
      setMessage('离开页面时登记尚未确认，请核对原回执。系统未重复提交。')
    }else if(returning.current&&previousVersion.current&&previousVersion.current!==q.data.version){
      setMessage('离开期间复核结果有变化，请重新勾选并核对归因。')
    }
    if(returning.current)submittedVersion.current=undefined
    interrupted.current=false
    returning.current=false
    previousVersion.current=q.data.version
  },[q.isSuccess,q.isFetching,q.data?.version,visibility.hidden])
  useEffect(()=>{
    function hide(){
      returning.current=true
      activeRead.current=null
      if(submission.current||submittedVersion.current){interrupted.current=true;setSelected([]);confirmWindow(false)}
      setReadbackFailed(false)
      submission.current?.abort()
      submission.current=null
      exportRequest.current?.abort()
      exportRequest.current=null
      setBusy(false)
      setMessage('')
      setVisibility(v=>v.hidden?v:{hidden:true,revision:v.revision+1})
    }
    function resume(){
      if(document.hidden)return hide()
      setVisibility(v=>v.hidden?{...v,hidden:false}:v)
    }
    resume()
    document.addEventListener('visibilitychange',resume)
    window.addEventListener('pagehide',hide)
    window.addEventListener('pageshow',resume)
    return ()=>{
      document.removeEventListener('visibilitychange',resume)
      window.removeEventListener('pagehide',hide)
      window.removeEventListener('pageshow',resume)
    }
  },[])
  async function refreshReceipts(){
    if(busy||q.isFetching||!q.data)return
    const ticket=activeRead.current=Symbol()
    const before=q.data.version
    setBusy(true)
    setSelected([])
    setMessage('')
    try{
      const fresh=await q.refetch()
      if(activeRead.current!==ticket)return
      if(!fresh.isSuccess||!before||fresh.data.version!==before)confirmWindow(false)
      if(fresh.isSuccess)setMessage(!before||!fresh.data.version?'已刷新归档回执，勾选已清空。':
        fresh.data.version===before?'当前筛选结果未变化，勾选已清空。':'当前筛选结果已变化，勾选已清空，请重新核对。')
    }finally{if(activeRead.current===ticket){activeRead.current=null;setBusy(false)}}
  }
  async function retryReadback(){
    if(busy||q.isFetching||activeRead.current)return
    const ticket=activeRead.current=Symbol()
    try{
      const refreshed=await q.refetch()
      if(activeRead.current===ticket&&refreshed.isSuccess)checkReadback(refreshed.data)
    }finally{if(activeRead.current===ticket)activeRead.current=null}
  }
  async function download(){
    if(locating||!q.data?.version||!q.data.total||busy||changed||exportRequest.current)return
    const controller=new AbortController()
    const exportSignal=AbortSignal.any([controller.signal,AbortSignal.timeout(30000)])
    exportRequest.current=controller
    setBusy(true)
    setMessage('')
    try{
      const res=await fetch('/api/v1/ads/term-receipts',{method:'POST',cache:'no-store',signal:exportSignal,
        headers:{'Content-Type':'application/json'},body:JSON.stringify({accountId,reportId,group,...search,action:'EXPORT',version:q.data.version})})
      if(!res.ok||!res.headers.get('content-type')?.startsWith('text/csv'))throw Error()
      const file=await res.blob()
      exportSignal.throwIfAborted()
      const link=document.createElement('a')
      link.href=URL.createObjectURL(file)
      const {from,to,report}=q.data.context
      link.download=['美国站搜索词复盘',from,to,report,q.data.version.slice(0,8)].join('-')+'.csv'
      link.click()
      setTimeout(()=>URL.revokeObjectURL(link.href),30000)
      setMessage('已生成 '+q.data.total+' 项复盘表，仅供内部核对。')
    }catch{
      if(controller.signal.aborted)return
      setSelected([])
      setMessage('未导出，请核对刷新后的范围和权限。')
      await q.refetch()
    }finally{if(exportRequest.current===controller){exportRequest.current=null;setBusy(false)}}
  }
  const items=q.data?.items??[]
  const resolving=filter==='failed'
  const reviewOnly=(!resolving&&!!(byDecision||byOutcome))||filter==='different'||filter==='unrated'||filter==='recorded'||filter==='resolved'
  const criteria=!resolving&&confirmed&&Number.isFinite(Number(target))&&Number(target)>0&&Number.isSafeInteger(Number(minimum))&&Number(minimum)>0?
    {target:Number(target),minimum:Number(minimum),confirmed:true}:undefined
  const incomplete=!resolving&&!!(target||minimum||confirmed)&&!criteria
  const available=items.filter(r=>resolving?r.receipt?.outcome==='执行失败'&&!r.receipt.resolvedAt:!r.receipt)
  const picked=available.filter(r=>selected.includes(r.row))
  const differences=criteria?picked.filter(r=>reviewDifference(signal(r,criteria.target,criteria.minimum,true),decision)).length:0
  const conflictCount=!resolving&&decision==='拟否定'?picked.filter(r=>r.otherGroupConverted).length:0
  const notice=(conflictCount?'所选 '+conflictCount+' 项在其他广告组有同词订单，否词前请核对适用范围。':'')+(differences?'选中项有 '+differences+' 项需额外复核，请核对建议与决定。':'')
  const groups=new Set(picked.map(r=>r.ordinal))
  const repeated=new Set(picked.map(r=>r.term.trim().toLowerCase())).size<picked.length
  const scope=groups.size>1?'涉及 '+groups.size+' 个广告组。'+(repeated?'有同名搜索词，请逐组核对。':''):''
  const subtotal=selectedTermSummary(picked)
  async function submit(){
    const versions=q.data?.context?.otherVersions
    const warning=versions?'同期还有 '+versions+' 个绑定版本，请确认未重复执行。\n':''
    if(incomplete||!picked.length||busy||submission.current||!window.confirm(warning+subtotal+'\n'+scope+notice+(resolving?'确认已在平台人工处理选中的 '+picked.length+' 项？将追加跟进记录，保留原失败回执，不会修改投放。':'确认登记 '+picked.length+' 项「'+decision+' / '+outcome+'」？登记后不可覆盖，不会修改亚马逊投放。')))return
    setBusy(true)
    const controller=new AbortController()
    submittedVersion.current=q.data?.sourceVersion
    submission.current=controller
    const {signal}=controller
    const operation=resolving?'RESOLVE':'RECORD'
    const entries=picked.map(r=>resolving?
      {row:r.receipt!.row,decision:r.receipt!.decision,outcome:'人工已处理'}:{row:r.row,decision,outcome,criteria})
    try{
      const data=await call({action:operation,confirm:true,sourceVersion:q.data?.sourceVersion,entries},AbortSignal.any([signal,AbortSignal.timeout(20000)]))
      if(signal.aborted)return
      if(data.total!==entries.length||!Number.isSafeInteger(data.created)||data.created<0||data.created>data.total)throw Error()
      setMessage('新增 '+data.created+' 项，重复 '+(data.total-data.created)+' 项')
      setSelected([])
    }catch(error){
      if(signal.aborted)return
      if(error instanceof Error&&error.message==='同期报告版本已变化'){
        submittedVersion.current=undefined
        setSelected([])
        confirmWindow(false)
        setMessage('同期报告版本已变化，本次未登记。请核对其他版本是否已执行，再重新勾选。')
        return
      }
      try{
        const check=await call({action:'VERIFY',operation,entries},AbortSignal.any([signal,AbortSignal.timeout(10000)]))
        if(signal.aborted)return
        if(check.verified!==entries.length)throw Error()
        setMessage('已核实本人原回执 '+check.verified+' 项，未重新提交。')
        setSelected([])
      }catch{
        if(signal.aborted)return
        setMessage('登记结果未确认，已清空勾选。请核对已有回执后再操作。')
        setSelected([])
      }
    }
    finally{
      if(!signal.aborted){
        const refreshed=await q.refetch()
        if(!signal.aborted){
          if(refreshed.isSuccess)checkReadback(refreshed.data)
          else setReadbackFailed(true)
        }
      }
      if(submission.current===controller){submission.current=null;setBusy(false)}
    }
  }
  if(visibility.hidden)return null
  if(q.isError)return readbackFailed?<div role="alert">
    提交后未能刷新列表。{q.error.message}。请先核对原回执，避免重复操作。
    <button className={field} disabled={busy||q.isFetching} onClick={retryReadback}>按原筛选重新读取（不提交）</button>
  </div>:<button onClick={()=>q.refetch()}>{q.error.message}，点击重试</button>
  if(!q.data||q.isFetching||!q.isFetchedAfterMount||q.isPaused)return <p>核验归档与权限中…</p>
  const {summary}=q.data
  return <fieldset disabled={busy} className="space-y-2">
    {q.data.context&&<p className="break-words font-medium">美国站 · {q.data.context.account} · {q.data.context.from} 至 {q.data.context.to} · 报告 {q.data.context.report}</p>}
    {q.data.context?.otherVersions>0&&<p role="status" className="text-amber-700">同期另有 {q.data.context.otherVersions} 个绑定版本。回执仅属于当前版本，请在报告对比中核对差异，避免重复执行。</p>}
    <button type="button" className={field} onClick={refreshReceipts} disabled={changed}>刷新归档回执并清空勾选</button>
    <p>仅记录人工自报。同一广告组的同名词合并统计，排序适用于全部筛选结果和导出。无销售额的 ACoS 排在末尾。翻页或排序会清空勾选。</p>
    <div className="flex flex-wrap items-center gap-2">
      <select aria-label="归档排序" className={field} value={sort} onChange={e=>{
        if(!changeScope())return
        setSort(e.target.value as ReceiptSort);setPage(1)
      }}>{receiptSorts.map(label=><option key={label}>{label}</option>)}</select>
      {fixedGroup===undefined&&q.data.sources?.length>1&&
        <select aria-label="筛选归档广告组" className={field+' max-w-full'} value={group??''} onChange={e=>{
          if(!changeScope())return
          setChosenGroup(Number(e.target.value)||undefined);setPage(1)
        }}>
          <option value="">全部广告组</option>
          {q.data.sources.map(s=><option key={s.ordinal} value={s.ordinal}>#{s.ordinal} · {s.name??'名称缺失或不一致'}</option>)}
        </select>}
      <input aria-label="搜索归档来源" placeholder="搜索词、广告活动或广告组" className={field+' max-w-full'} maxLength={512}
        value={draft} onChange={e=>setDraft(e.target.value)} onKeyDown={e=>{
          if(e.key==='Enter'&&!e.nativeEvent.isComposing){e.preventDefault();applyQuery()}
        }}/>
      <label><input type="checkbox" checked={draftExact} disabled={!draft.trim()&&!draftExact} onChange={e=>setDraftExact(e.target.checked)}/> 仅精确匹配归档搜索词</label>
      <button className={field} type="button" onClick={applyQuery} disabled={!draftExact&&draft.trim().length>120}>查询来源</button>
      {changed&&<button className={field} type="button" onClick={()=>{setDraft(query);setDraftExact(exact)}}>撤销查询修改</button>}
      {!draftExact&&draft.trim().length>120&&<span role="alert">超过 120 字符，请缩短或改用精确匹配。</span>}
      <select aria-label="筛选人工决定"  className={field} value={byDecision} onChange={e=>refine(e.target.value,byOutcome)}>
        <option value="">全部人工决定</option>{decisions.map(v=><option key={v}>{v}</option>)}
      </select>
      <select aria-label="筛选原始执行结果" className={field} value={byOutcome} onChange={e=>refine(byDecision,e.target.value)}>
        <option value="">全部原始结果</option>{['保留观察','人工已处理','执行失败'].map(v=><option key={v}>{v}</option>)}
      </select>
      {(chosenGroup||byDecision||byOutcome||query)&&<><button className={field} onClick={()=>{if(!refine('',''))return;setPerformance({});setChosenGroup(undefined);setQuery('');setDraft('');setExact(false);setDraftExact(false);setFilter('all')}}>清除筛选</button>
        <span>按首次登记统计。执行失败后已处理的项目可在「已跟进」查看。</span></>}
    </div>
    <TermPerformanceFilter label="归档效果筛选" value={performance} onChange={next=>{
      if(!changeScope())return
      setPerformance(next);setPage(1)
    }}/>
    {query&&<p className="break-all">当前查询范围为「{query}」 · {exact?'仅精确匹配搜索词':'搜索词或来源包含'}</p>}
    <div className="flex flex-wrap gap-2" role="group"   aria-label="按登记状态筛选">
      {(Object.keys(filters) as (keyof typeof filters)[]).map(k=><button key={k} type="button" disabled={k==='pending'&&!!(byDecision||byOutcome)}
        aria-pressed={filter===k} className={field+' aria-pressed:bg-primary aria-pressed:text-primary-foreground'}
        onClick={()=>{if((filter===k&&page===1)||!changeScope())return;setFilter(k);setPage(1)}}>
        {filters[k]}（{q.data.counts[k]??0}）</button>)}
    </div>
    {q.data.backlog&&(q.data.counts.pending>0||q.data.counts.failed>0)&&<div className="flex flex-wrap gap-x-5 gap-y-1 tabular-nums">
      <span>当前条件下跨页统计（切换登记状态前）</span>
      {(['failed','pending'] as const).map(key=>{
        const amount=q.data.backlog[key]
        return q.data.counts[key]>0&&<span key={key}>
          {key==='failed'?'失败待跟进':'未登记'}花费 ${termMoney(amount.spend)}，其中零订单花费 ${termMoney(amount.zeroOrderSpend)}
        </span>
      })}
    </div>}
    {filter==='different'&&<div className="space-y-1">
      <p>按登记时的建议和人工决定对照，含后续已处理项。差异仅供复盘，不代表操作有误。</p>
      <ul className="flex flex-wrap gap-3">{q.data.differenceReasons.map(r=><li key={r.label}>{r.label} · {r.count} 项</li>)}</ul>
    </div>}
    {filter==='crossGroup'&&<p>仅列出本组零订单、所选范围内其他组同词有订单的来源。逐组核对后再决定是否否定。</p>}
    {filter==='unrated'&&<p>这些回执没有保存建议快照，不按当前目标回推当时的判断。</p>}
    <div className="flex flex-wrap gap-x-5 gap-y-1 rounded-md bg-muted p-3 tabular-nums">
      <button type="button" className={field} disabled={!q.data.version||!q.data.total||changed} onClick={download}>导出筛选全部（{q.data.total}）</button>
      <strong>筛选合计 · {q.data.total} 项</strong>
      {Number.isInteger(summary.distinctTerms)&&<span>去重搜索词 {summary.distinctTerms} 个 · 同词分广告组登记</span>}
      <span>花费 ${termMoney(summary.spend)}</span><span>{conversionLabel([summary])}</span>
      {Number.isInteger(summary.zeroOrderCount)&&<span>筛选内零订单来源 {summary.zeroOrderCount} 项 · 花费 ${termMoney(summary.zeroOrderSpend)}</span>}
      {summary.conflictCount>0&&<strong className="text-amber-700">其中 {summary.conflictCount} 项在其他组有同词订单 · 花费 ${termMoney(summary.conflictSpend)}，请逐组复核。</strong>}
      <span>7 天销售 ${termMoney(summary.sales)}</span>
      <span>ACoS {summary.acos===null?'—':summary.acos.toFixed(1)+'%'}</span>
    </div>
    {!reviewOnly&&<div className="flex flex-wrap gap-2">
      {!resolving&&<div className="flex w-full flex-wrap items-center gap-2">
        <label>目标 ACoS % <input className={field+' w-24'} type="number" value={target} onChange={e=>setTarget(e.target.value)}/></label>
        <label>最低点击 <input className={field+' w-24'} type="number" value={minimum} onChange={e=>setMinimum(e.target.value)}/></label>
        <label><input type="checkbox" checked={confirmed} onChange={e=>confirmWindow(e.target.checked)}/> 已核实 7 天归因期</label>
        <p className="w-full text-muted-foreground">{incomplete?'请填写正数目标、正整数点击门槛并核实归因期，或清空两项并取消勾选。':'选填。按广告组内同名词汇总计算，登记时保存门槛。未填写时仅登记人工决定。'}</p>
      </div>}
      <button className={field} disabled={!available.length} onClick={()=>setSelected(available.map(r=>r.row))}>{resolving?'勾选本页失败项':'勾选本页未登记来源'}</button>
      <button className={field} onClick={()=>setSelected([])}>清空</button>
      {!resolving&&<><select className={field} aria-label="归档决定" value={decision} onChange={e=>setDecision(e.target.value)}>{decisions.map(d=><option key={d}>{d}</option>)}</select>
      <select className={field} aria-label="归档结果" value={outcome} onChange={e=>setOutcome(e.target.value)}>{['保留观察','人工已处理','执行失败'].map(d=><option key={d}>{d}</option>)}</select>
      </>}
      <button className={field} disabled={!picked.length||incomplete||changed} onClick={submit}>{resolving?'追加已处理记录':'登记回执'}（{picked.length}）</button>
    </div>}
    {changed&&<p>查询条件尚未应用。请查询来源或撤销修改后再登记。</p>}
    {!!picked.length&&<div aria-live="polite">
      <p className="tabular-nums">{subtotal}</p>
      {scope&&<p className="text-amber-700">{scope}</p>}
    </div>}
    {notice&&<p className="text-amber-700">{notice}</p>}
    <p role="status">{message}</p>
    {!items.length&&<p>当前筛选下没有搜索词。</p>}
    <div className="max-h-96 overflow-auto"><table className="w-full min-w-[1050px] text-left tabular-nums">
      <thead className="sticky top-0 bg-background"><tr>{['搜索词','广告来源','曝光','点击','花费 USD','7 天订单','点击率','转化率','CPC USD','7 天销售 USD','ACoS','复核依据','已登记'].map(h=><th className="px-2 py-2 whitespace-nowrap" key={h}>{h}</th>)}</tr></thead>
      <tbody>{items.map(r=><tr className="border-t [&>td]:p-2" key={r.row}>
        <td><label><input type="checkbox" disabled={!available.includes(r)} checked={picked.includes(r)}
          onChange={e=>setSelected(e.target.checked?[...selected,r.row]:selected.filter(n=>n!==r.row))}/> {r.term}</label>{r.lines>1&&<small>（合并 {r.lines} 行）</small>}
          {r.termSources>1&&<div className="text-xs">筛选内同词共 {r.termSources} 组，{r.orderedSources} 组有订单
          </div>}
          {r.otherGroupConverted&&<strong className="block text-amber-700">筛选前其他组有同词订单，否词前请核对适用范围。</strong>}</td>
        <td>#{r.ordinal} · {r.sourceName??'名称缺失或不一致'}<div className="text-xs text-muted-foreground">{r.source}</div></td><td>{r.impressions??'—'}</td><td>{r.clicks}</td>
        <td>{termMoney(r.spend)}</td><td>{r.orders??'—'}</td><RateCells rates={termRates(r)}/><td>{termMoney(r.sales)}</td>
        <td>{r.acos==null?'—':r.acos.toFixed(1)+'%'}</td>
        <td className="min-w-44">{r.receipt?r.receipt.basis?
          <>{r.receipt.basis.status??'历史门槛'} · 目标 {r.receipt.basis.target}% · 至少 {r.receipt.basis.minimum} 次点击
            <div>{r.receipt.basis.version?'规则 v'+r.receipt.basis.version+' · '+r.receipt.basis.hint:'未保存当时建议'}</div>
            <strong className="text-amber-700">{r.receipt.basis.difference}</strong></>:'未记录门槛':
          criteria?<>{reviewHint(signal(r,criteria.target,criteria.minimum,true))}
            <div className="text-amber-700">{reviewDifference(signal(r,criteria.target,criteria.minimum,true),decision)}</div></>:'—'}</td>
        <td>{r.receipt?r.receipt.decision+' · '+r.receipt.outcome+(r.receipt.resolvedAt?' → 人工已处理':''):'—'}
          {r.receipt?.at&&<div className="text-xs text-muted-foreground">登记 {new Date(r.receipt.at).toLocaleString('zh-CN')}</div>}
          {r.receipt?.resolvedAt&&<div className="text-xs text-muted-foreground">跟进 {new Date(r.receipt.resolvedAt).toLocaleString('zh-CN')}</div>}
        </td>
      </tr>)}</tbody>
    </table></div>
    <button className={field} disabled={q.data.page===1} onClick={()=>{if(changeScope())setPage(q.data.page-1)}}>上一页</button>
    <span> 第 {q.data.page} 页 · 共 {q.data.total} 项 </span>
    <button className={field} disabled={q.data.page*50>=q.data.total} onClick={()=>{if(changeScope())setPage(q.data.page+1)}}>下一页</button>
  </fieldset>
}

function RateCells({rates}:{rates:ReturnType<typeof termRates>}){
  return <><td>{rates.ctr?rates.ctr+'%':'—'}</td><td>{rates.cvr?rates.cvr+'%':'—'}</td><td>{rates.cpc??'—'}</td></>
}

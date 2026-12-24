'use client'
import {targetLabel,targetSummary} from '@/lib/ads/target-labels'
import {reviewCell} from '@/lib/ads/term-review'
import {type TargetSheet,reconcileTargets,targetTrial,reconcileKeywords,type KeywordSheet,keywordTrial,budgetCents,previewBudgets,budgetReview,budgetSubtotal,reconcileBudgets,type BudgetSheet} from '@/lib/ads/campaign-budget'
import {useSyncExternalStore,useState,useLayoutEffect,useRef,useImperativeHandle,type Ref} from 'react'

function confirmBaseline(kind:string,prior:{at:string;lines:readonly unknown[]}|undefined,count:number){
  return !prior||!count||window.confirm('导出将替换本页'+kind+'核对基准（'+new Date(prior.at).toLocaleString()+'，'+prior.lines.length+' 项）。新基准含 '+count+' 项。取消可保留原基准，不会修改投放。')
}

type ReceiptRows=()=>unknown[][]
type CsvRow=(row:readonly unknown[],index:number)=>string
type TermReview={origin?:HTMLButtonElement;signal:AbortSignal;term:string;from:string;to:string;products:string}
type SourceReview=Pick<TermReview,'term'|'from'|'to'>
function sourceOf(scope?:Scope):SourceReview|undefined{
  if(!scope?.review)return
  const {term,from,to}=scope.review
  return {term,from,to}
}
function reviewRows(write:CsvRow,source?:SourceReview):CsvRow{
  if(!source)return write
  return (row,index)=>write([...(index===0?['来源搜索词','报告开始日期','报告结束日期']:
    [source.term,source.from,source.to]),...row],index)
}
function useExpiredReview(signal?:AbortSignal){
  return useSyncExternalStore(notify=>{
    signal?.addEventListener('abort',notify)
    return ()=>signal?.removeEventListener('abort',notify)
  },()=>signal?.aborted??false,()=>false)
}
function ReviewContext({review}:{review:TermReview}){
  return <div className="w-full break-all">
    <b>待复核搜索词 · {review.term}</b>（{review.from} 至 {review.to}）
    <p>本组推广配置 · {review.products}</p>
    <small>配置不能证明该词的历史触发来源或成交商品。</small>
  </div>
}
type Scope={review?:TermReview;sameText?:boolean;campaign:string;group?:string;label:string}
type OpenScope=(scope?:Scope)=>void
function inScope(row:{campaign:string;group:string},scope?:Scope){
  return !scope||(row.campaign===scope.campaign&&(!scope.group||row.group===scope.group))
}
import type {readUSAds} from '@/lib/ads/live-read'

export type OpenLiveGroup=(ref:string,kind:'keywords'|'targets'|'budget',review?:TermReview)=>string
export function LiveCampaigns({accountId,accountName,accountVersion,lookup,onBaseline}:{accountId:string;accountName:string;onBaseline?:(active:boolean)=>void;accountVersion?:string;lookup?:Ref<OpenLiveGroup>}){
  const [budgetSource,setBudgetSource]=useState<{review:TermReview;campaign:string;group:string;label:string;state:string;cents:number|null}>()
  const expiredBudget=useExpiredReview(budgetSource?.review.signal)
  const budgetPanel=useRef<HTMLDivElement>(null)
  useLayoutEffect(()=>{
    if(expiredBudget){setBudgetSource(undefined);return}
    if(budgetSource){
      budgetPanel.current?.focus({preventScroll:true})
      budgetPanel.current?.scrollIntoView({block:'center'})
    }
  },[budgetSource,expiredBudget])
  const keywords=useRef<OpenScope>(null)
  const targeting=useRef<OpenScope>(null)
  const [data,setData]=useState<Awaited<ReturnType<typeof readUSAds>>>()
  const [targets,pinTargets]=useState<TargetSheet&{source?:SourceReview}>()
  const [bids,pin]=useState<KeywordSheet&{source?:SourceReview}>()
  const [sheet,setSheet]=useState<BudgetSheet>()
  const [keywordChecks,setKeywordChecks]=useState(0)
  const [targetSelections,setTargetSelections]=useState(0)
  const [keywordReceipts,setKeywordReceipts]=useState(0)
  const [targetReceipts,setTargetReceipts]=useState(0)
  const keywordRows=useRef<ReceiptRows>(null)
  const targetRows=useRef<ReceiptRows>(null)
  const retained=!!(sheet||bids||targets)
  useLayoutEffect(()=>{
    onBaseline?.(retained)
    return ()=>onBaseline?.(false)
  },[retained,onBaseline])
  const csvRow:CsvRow=(row,index)=>{
    const scope=index===0?['站点','广告账户','ERP 广告账户编号','绑定版本']:
      ['US',accountName,'ID:'+accountId,accountVersion??'未取得版本']
    return [...scope,...row].map(reviewCell).join(',')
  }
  useImperativeHandle(lookup,()=> (ref,kind,review)=>{
    if(kind==='budget')setBudgetSource(undefined)
    if(!data)return '请先读取下方亚马逊实时数据，再查看当前设置。'
    if(!/^[a-f0-9]{64}$/.test(ref))return '报告缺少可核对的广告组标识。'
    const found=data.campaigns.flatMap(c=>c.groups.filter(g=>g.ref===ref).map(g=>({c,g})))
    if(found.length!==1||!found[0].c.campaignId)return '当前活动与广告组未唯一匹配，未按名称推断。'
    const {c,g}=found[0]
    if(kind==='budget'){
      if(!review||review.signal.aborted||data.metrics.slice(0,2).length!==2||
        data.metrics.slice(0,2).some(m=>m.status!==200||m.more)||
        data.campaigns.filter(row=>row.campaignId===c.campaignId).length!==1)
        return '请先核对完整活动与广告组数据，再查看预算。'
      setBudgetSource({review,campaign:c.campaignId!,group:g.id,label:c.name+' / '+g.name,
        state:c.state+' / '+g.state,cents:budgetCents(c)})
      return ''
    }
    const open=kind==='keywords'?keywords.current:targeting.current
    if(!open)return '未载入对应配置，请重新读取。'
    open({review,campaign:c.campaignId!,group:g.id,label:c.name+' / '+g.name})
    return ''
  })
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const [search,setSearch]=useState('')
  const [state,setState]=useState('')
  type Campaign=Awaited<ReturnType<typeof readUSAds>>['campaigns'][number]
  const [picked,pick]=useState(new Set<Campaign>())
  const [change,setChange]=useState('')
  const [sort,setSort]=useState('')
  const [limit,setLimit]=useState('')
  const clear=()=>{setLimit('');pick(new Set());setChange('')}
  const [decisions,setDecisions]=useState(new Map<string,string>())
  useLayoutEffect(()=>{
    if(!decisions.size&&!keywordReceipts&&!targetReceipts)return
    const warn=(event:BeforeUnloadEvent)=>{event.preventDefault();event.returnValue=true}
    window.addEventListener('beforeunload',warn)
    return ()=>window.removeEventListener('beforeunload',warn)
  },[decisions.size,keywordReceipts,targetReceipts])
  const outcomes=['已人工执行','保留原预算','暂缓处理','需再核实']
  function markBudget(ids:string[],value:string,blankOnly=false){
    setDecisions(previous=>{
      const next=new Map(previous)
      for(const id of ids){
        if(blankOnly&&next.has(id))continue
        if(value)next.set(id,value)
        else next.delete(id)
      }
      return next
    })
  }
  async function refresh(){
    if((keywordChecks||targetSelections||decisions.size||keywordReceipts||targetReceipts)&&!window.confirm('重新读取会清空已勾选的关键词 '+keywordChecks+' 条、定向 '+targetSelections+' 条，以及本页人工回执 '+(decisions.size+keywordReceipts+targetReceipts)+' 条。请先导出需要的核对项。确认继续？'))return
    setReceiptFilter('')
    setDecisions(new Map())
    clear()
    setBusy(true)
    setError('')
    setBudgetSource(undefined)
    setData(undefined)
    try{
      const res=await fetch('/api/v1/ads/live',{method:'POST',cache:'no-store',redirect:'manual',headers:{'Content-Type':'application/json'},body:JSON.stringify({accountId,accountVersion})})
      const blocked=[401,403,404,409].includes(res.status)||res.type==='opaqueredirect'||res.redirected||
        (res.ok&&!res.headers.get('content-type')?.includes('application/json'))
      if(blocked){setSheet(undefined);pin(undefined);pinTargets(undefined)}
      const result=await res.json().catch(()=>null)
      if(blocked||!res.ok){
        setError(blocked?'活动访问已撤回或登录已失效，请重新核对账户权限。':result?.message||'读取失败，请重试')
      }else if(!Array.isArray(result?.campaigns)||!Array.isArray(result?.metrics)||!result.metrics.length||!Number.isFinite(Date.parse(result.at))){
        setError('活动响应不完整，无法核对预算和竞价，请重新读取。')
      }else setData(result)
    }catch{setError('连接中断，请重试')}finally{setBusy(false)}
  }
  const rows=data?.campaigns.filter(r=>(!state||r.state===state)&&[r.name,r.campaignId,...(r.groups??[]).flatMap(g=>[g.name,g.id])].some(v=>v?.toLowerCase().includes(search.trim().toLowerCase())))??[]
  if(sort)rows.sort((a,b)=>a.budget===null?Number(b.budget!==null):b.budget===null?-1:
    (a.budget-b.budget)*(sort==='asc'?1:-1))
  const eligible=rows.filter(r=>budgetCents(r)!==null)
  const plan=previewBudgets(rows,picked,change)
  const money=(cents:number)=>'$'+(cents/100).toFixed(2)
  const partial=data?.metrics[0].more
  const review=partial?null:budgetReview(rows,picked,change,limit,data?.campaigns)
  const targetChecks=targets&&data&&data.linkedTargets&&[0,1,3].every(i=>data.metrics[i]?.status===200&&!data.metrics[i].more)
    ?reconcileTargets(targets,data.linkedTargets,data.at):null
  const checks=bids&&data&&data.linkedKeywords&&[0,1,2].every(i=>data.metrics[i]?.status===200&&!data.metrics[i].more)
    ?reconcileKeywords(bids,data.linkedKeywords,data.at):null
  const comparison=sheet&&data&&!partial&&data.metrics[0].status===200?reconcileBudgets(sheet,data.campaigns,data.at):null
  const [onlyIssues,setOnlyIssues]=useState(false)
  const issues=comparison?.filter(r=>r.needsReview)??[]
  const [budgetQuery,setBudgetQuery]=useState('')
  const [budgetReason,setBudgetReason]=useState('')
  const [receiptFilter,setReceiptFilter]=useState('')
  function receiptWarning(row:NonNullable<typeof comparison>[number]){
    const answer=decisions.get(row.id)
    if(answer!=='已人工执行'&&answer!=='保留原预算')return ''
    if(row.actual===null)return '当前预算不可比，请核实回执'
    if(answer==='保留原预算'&&row.actual!==row.before)return '当前金额与原预算不符'
    if(answer==='已人工执行'&&row.actual!==row.amount)return '当前金额与执行回执的试算值不符'
    return row.renamed?'活动已改名，请核实回执':''
  }
  const warnings=comparison?.filter(receiptWarning).length??0
  const budgetNeedle=budgetQuery.trim().toLowerCase()
  const budgetMatches=(onlyIssues?issues:comparison??[]).filter(r=>!budgetNeedle||
    [r.id,r.name,r.currentName].some(value=>value?.toLowerCase().includes(budgetNeedle)))
  const visible=budgetMatches.filter(r=>{
    if(receiptFilter==='回执待核对'){
      if(!receiptWarning(r))return false
    }else if(receiptFilter&&receiptFilter!==(decisions.get(r.id)??'未填写'))return false
    switch(budgetReason){
      case '活动改名':return r.renamed
      case '高于试算':return r.difference!==null&&r.difference>0
      case '低于试算':return r.difference!==null&&r.difference<0
      case '无法比较':return r.difference===null
      case '金额一致':return r.difference===0
      default:return true
    }
  })
  const included=visible.filter(r=>decisions.has(r.id)).length
  const subtotal=budgetSubtotal(visible)
  const dollars=(v:number)=>(v/100).toFixed(2)
  const filled=comparison?.filter(r=>decisions.has(r.id))??[]
  function exportComparison(allFilled=false){
    const output=allFilled?filled:visible
    if(!sheet||!data||!output.length)return
    const csv=[['基准时间','核对时间','范围','差异筛选','活动查询','导出条数','活动编号','原活动名称','当前活动名称','当前状态','名称核对','原日预算 USD','试算 USD','当前 USD','当前减试算 USD','核对结果','人工回执（本页填写）','回执核对提示','回执筛选','人工核实备注'],
      ...output.map(r=>[sheet.at,data.at,allFilled?'全部已填回执':onlyIssues?'待核实':'全部',allFilled?'全部差异类型':budgetReason||'全部差异类型',allFilled?'':budgetQuery.trim(),output.length,'ID:'+r.id,r.name,r.currentName,r.currentState,
        r.currentName===null?'未唯一匹配':r.renamed?'已改名':'一致',dollars(r.before),
        dollars(r.amount),r.actual===null?'':dollars(r.actual),r.difference===null?'':dollars(r.difference),r.status,decisions.get(r.id)??'未填写',receiptWarning(r),allFilled?'已填写':receiptFilter||'全部回执',''])]
      .map(csvRow).join('\r\n')
    saveCsv(csv,allFilled?'US-SP-budget-receipts.csv':onlyIssues?'US-SP-budget-issues.csv':'US-SP-budget-check.csv')
  }
  function download(){
    if(!review||review.over||!data)return
    if(!confirmBaseline(decisions.size?'预算（同时清空本页人工回执）':'预算',sheet&&{at:sheet.at,lines:sheet.review.lines},review.lines.length))return
    const csv=[['用途','采集时间','活动编号','活动名称','原日预算 USD','调整 %','试算 USD','筛选后合计 USD','筛选上限 USD','人工决定','执行回执'],
      ...review.lines.map(r=>['人工复核',data.at,'ID:'+r.id,r.name,dollars(r.before),change,dollars(r.amount),dollars(review.total),dollars(review.cap),'',''])]
      .map(csvRow).join('\r\n')
    saveCsv(csv,'US-SP-budget-review.csv')
    setOnlyIssues(false)
    setBudgetQuery('');setBudgetReason('')
    setReceiptFilter('')
    setDecisions(new Map())
    setSheet({at:data.at,review})
  }
  const receiptTotal=filled.length+keywordReceipts+targetReceipts
  function downloadReceipts(){
    if(!data||busy||!receiptTotal)return
    const rows=[
      ...filled.map(r=>['活动日预算',sheet?.at,data.at,'ID:'+r.id,'','',r.name,'',dollars(r.before),dollars(r.amount),
        r.actual===null?'':dollars(r.actual),r.currentState,r.status,decisions.get(r.id),receiptWarning(r),'','','']),
      ...(keywordRows.current?.()??[]),...(targetRows.current?.()??[])
    ]
    if(rows.length!==receiptTotal){setError('回执数量已变化，请重新核对后导出。');return}
    const headers=['项目','基准时间','核对时间','活动编号','广告组编号','项目编号','原名称或条件','匹配或类型','原值 USD','试算 USD','当前 USD','当前状态','平台核对结果','本页人工回执','回执核对提示','来源搜索词','报告开始日期','报告结束日期']
    saveCsv([headers,...rows].map(csvRow).join('\r\n'),'US-SP-manual-receipts.csv')
  }
  function links(scope:Scope){
    if(!data)return null
    const kw=data.linkedKeywords?.filter(k=>inScope(k,scope)).length
    const tg=data.linkedTargets?.filter(t=>inScope(t,scope)).length
    return <div className="my-1 flex flex-wrap gap-3 text-xs text-primary">
      {data.metrics[2]?.status===200&&<button type="button" className="underline" disabled={!kw} onClick={()=>keywords.current?.(scope)}>查看关键词（{kw}）</button>}
      {data.metrics[3]?.status===200&&<button type="button" className="underline" disabled={!tg} onClick={()=>targeting.current?.(scope)}>查看定向（{tg}）</button>}
    </div>
  }
  return <section className="rounded-xl border bg-card p-4 space-y-4">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div><h2 className="font-semibold">美国站 · 商品推广</h2>
      <p className="text-sm text-muted-foreground">仅查询已启用和暂停的投放。{!accountId?'请先在报告区选择账户。':'实时读取需要广告管理权限。'}</p></div>
      <button type="button" disabled={busy||!accountId} onClick={refresh} className="rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground disabled:opacity-50">{busy?'读取中…':'读取亚马逊实时数据'}</button>
    </header>
    {!!receiptTotal&&data&&<div className="rounded border p-3 text-sm">
      <button className="underline" type="button" onClick={downloadReceipts}>合并导出本页人工回执（{receiptTotal}）</button>
      <p>日预算 {filled.length} 条 · 关键词 {keywordReceipts} 条 · 定向 {targetReceipts} 条。包含筛选外回执，预算与单次竞价不可相加。重新读取或切换账户前请保存文件。</p>
    </div>}
    {targets&&<div className="space-y-2 rounded border p-3 text-sm">
      <strong>定向竞价核对 · {targets.lines.length} 条有效试算</strong>
      {targets.source&&<p className="break-all">来源搜索词 · {targets.source.term}（{targets.source.from} 至 {targets.source.to}）</p>}
      <p>无有效试算的导出不会替换原定向核对单。重新读取会清空未导出选择，核对结果仅反映当前设置。</p>
      <button disabled={busy} className="mr-4 underline" onClick={refresh}>重新读取并核对定向</button>
      <button disabled={busy} className="underline" onClick={()=>{if(!targetSelections&&!targetReceipts||window.confirm('移除定向核对单会清空已勾选的核对项和本页人工回执，确认继续？'))pinTargets(undefined)}}>移除定向核对单</button>
      {targetChecks&&data?<BidCheck receiptRows={targetRows} source={targets.source} onReceipts={setTargetReceipts} onCount={setTargetSelections} csvRow={reviewRows(csvRow,targets.source)} target rows={targetChecks.map(r=>({...r,text:r.expression,match:r.kind}))} before={targets.at} after={data.at}/>:<p>等待较新的完整活动、广告组与定向数据。</p>}
    </div>}
    {bids&&<div className="space-y-2 rounded border p-3 text-sm">
      <strong>关键词竞价核对 · {bids.lines.length} 条有效试算</strong>
      {bids.source&&<p className="break-all">来源搜索词 · {bids.source.term}（{bids.source.from} 至 {bids.source.to}）</p>}
      <p>无有效试算的导出不会替换原关键词核对单。重新读取将清空未导出的选择。金额一致不能证明已执行。</p>
      <button className="mr-4 underline" disabled={busy} onClick={refresh}>重新读取并核对竞价</button>
      <button className="underline" disabled={busy} onClick={()=>{if(!keywordChecks&&!keywordReceipts||window.confirm('移除关键词核对单会清空已勾选的核对项和本页人工回执，确认继续？'))pin(undefined)}}>移除竞价核对单</button>
      {checks&&data?<BidCheck receiptRows={keywordRows} source={bids.source} onReceipts={setKeywordReceipts} onCount={setKeywordChecks} csvRow={reviewRows(csvRow,bids.source)} rows={checks} before={bids.at} after={data.at}/>:<p>等待较新的完整活动、广告组与关键词数据。</p>}
    </div>}
    {sheet&&<div className="space-y-2 rounded-lg border p-3 text-sm">
      <div className="flex flex-wrap items-center gap-3">
        <strong>最近导出的预算复核单 · {sheet.review.lines.length} 个活动</strong>
        <button type="button" disabled={busy} className="text-primary underline" onClick={refresh}>重新读取并核对预算</button>
        <button type="button" disabled={busy} className="underline" onClick={()=>{if(decisions.size&&!window.confirm('移除会清空本页预算回执，请先导出。确认移除？'))return;setDecisions(new Map());setSheet(undefined)}}>移除复核单</button>
      </div>
      <p>基准采集于 {new Date(sheet.at).toLocaleString()}。仅保留本页最近一次导出，按活动编号核对，不受当前筛选影响。活动改名后，即使金额一致也需核实。</p>
      {comparison?<div className="overflow-x-auto">
        <p>核对时间 {new Date(data!.at).toLocaleString()}。金额一致仅代表当前设置相同，不能证明操作人或执行时间。</p>
        <div className="my-2 flex flex-wrap items-center gap-3">
          <span>符合试算 {comparison.length-issues.length} 个 · 待核实 {issues.length} 个</span>
          <label><input type="checkbox" checked={onlyIssues} onChange={e=>setOnlyIssues(e.target.checked)}/> 只看待核实</label>
          <input aria-label="搜索预算核对活动" placeholder="活动编号、原名或当前名称" className="rounded border bg-background p-1"
            maxLength={256} value={budgetQuery} onChange={e=>setBudgetQuery(e.target.value)}/>
          <select aria-label="预算差异筛选" className="rounded border bg-background p-1" value={budgetReason} onChange={e=>setBudgetReason(e.target.value)}>
            <option value="">全部差异类型</option>
            {['活动改名','高于试算','低于试算','无法比较','金额一致'].map(reason=><option key={reason}>{reason}</option>)}
          </select>
          <select aria-label="预算回执筛选" value={receiptFilter} onChange={e=>setReceiptFilter(e.target.value)} className="rounded border bg-background p-1">
            <option value="">全部回执</option>
            {['未填写','回执待核对',...outcomes].map(value=><option key={value}>{value}</option>)}
          </select>
          {(budgetQuery||budgetReason||onlyIssues||receiptFilter)&&<button onClick={()=>{setReceiptFilter('');setBudgetQuery('');setBudgetReason('');setOnlyIssues(false)}}>清除预算核对筛选</button>}
          <button type="button" className="text-primary underline disabled:opacity-50" disabled={!visible.length} onClick={()=>exportComparison()}>导出核对结果（{visible.length}）</button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span>本页预算回执 {decisions.size} / {comparison.length} · 筛选内未填 {visible.filter(r=>!decisions.has(r.id)).length} 项</span>
          <button type="button" className="text-primary underline disabled:opacity-50" disabled={!filled.length}
            onClick={()=>exportComparison(true)}>导出全部已填回执（{filled.length}）</button>
          {warnings>0&&<button type="button" className="underline text-amber-700" onClick={()=>{
            setBudgetQuery('');setBudgetReason('');setOnlyIssues(false);setReceiptFilter('回执待核对')
          }}>查看全部待核对回执（{warnings}）</button>}
          {included<decisions.size&&<p role="status">当前导出仅含 {included} 条已填回执，另有 {decisions.size-included} 条在筛选外。</p>}
          {['暂缓处理','需再核实'].map(value=><button type="button" key={value} className="underline disabled:opacity-50"
            disabled={!visible.some(r=>!decisions.has(r.id))}
            onClick={()=>markBudget(visible.map(r=>r.id),value,true)}>未填项批量标为{value}</button>)}
          <p className="w-full">「导出核对结果」仅包含筛选内活动。「导出全部已填回执」跨筛选留存本页已填记录。离开前请保存文件。填写不会修改广告，也不会替代平台核对。</p>
        </div>
        {visible.length>0&&<p className="my-2 tabular-nums">筛选内可比日预算 {subtotal.count} 项 · 排除 {subtotal.excluded} 项
          {subtotal.totals?<> · 试算 {money(subtotal.totals.expected)} · 当前 {money(subtotal.totals.current)} · 净差额 {subtotal.totals.delta<0?'−':subtotal.totals.delta>0?'+':''}{money(Math.abs(subtotal.totals.delta))}</>
            :subtotal.overflow?' · 合计超出精度范围':' · 无可比金额'}（日预算快照，非实际花费）</p>}
        {!visible.length&&<p>没有符合当前核对条件的活动。</p>}
        <table className="w-full whitespace-nowrap text-left tabular-nums"><thead><tr>
          <th>原活动 / 编号</th><th>当前活动 / 状态</th><th>原日预算</th><th>试算</th><th>当前</th><th>当前 − 试算</th><th>核对结果</th><th>人工回执</th>
        </tr></thead><tbody>{visible.map(r=><tr key={r.id} className="border-t">
          <td>{r.name}<small className="block">{r.id}</small></td>
          <td>{r.currentName??'—'}<small className="block">{r.currentState??'—'}{r.renamed&&<strong className="ml-1 text-amber-700">已改名，需核实</strong>}</small></td>
          <td>{money(r.before)}</td><td>{money(r.amount)}</td>
          <td>{r.actual===null?'—':money(r.actual)}</td><td>{r.difference===null?'—':(r.difference>0?'+':'')+money(r.difference)}</td>
          <td className={r.needsReview?'text-amber-700':''}>{r.status}</td>
          <td><select aria-label={'预算人工回执 '+r.id} value={decisions.get(r.id)??''} onChange={e=>markBudget([r.id],e.target.value)}>
            <option value="">未填写</option>{outcomes.map(value=><option key={value}>{value}</option>)}
          </select>{receiptWarning(r)&&<p className="text-amber-700">{receiptWarning(r)}</p>}</td>
        </tr>)}</tbody></table>
      </div>:<p>等待更新的活动数据。重新读取会清空当前试算。</p>}
    </div>}
    {error&&<p role="alert">{error}</p>}
    {data&&<>
      <p className="text-sm">账户核验通过 · {new Date(data.at).toLocaleString()} · USD</p>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">{data.metrics.map((m,i)=>
        <div key={i} className="rounded-lg bg-muted p-3"><div className="text-xs">{['广告活动','广告组','关键词','定向项'][i]}</div>
          <strong className="text-xl tabular-nums">{m.total?.toLocaleString()??'不可用'}</strong>
          {m.more&&<div>已载入 {m.loaded} 条</div>}
          {m.status!==200&&<div>接口返回 {m.status}</div>}
        </div>)}</div>
      {data.metrics[2]?.status===200&&data.linkedKeywords&&<KeywordList csvRow={csvRow} baseline={bids} opener={keywords} data={data} pin={pin}/>}
      {data.metrics[3]?.status===200&&data.linkedTargets&&<TargetList csvRow={csvRow} baseline={targets} opener={targeting} data={data} pin={pinTargets}/>}
      {data.metrics[0].status===200&&<>
        {data.unlinkedGroups>0&&<details className="rounded border p-3 text-sm">
          <summary className="cursor-pointer">未关联广告组（{data.unlinkedGroups}） · 不计入当前活动预算</summary>
          {data.unlinkedGroups>data.missingParents&&<p>编号异常 {data.unlinkedGroups-data.missingParents} 个，无法核对。</p>}
          <ul className="divide-y">{data.detached.map(g=><li key={g.id} className="break-all py-2">
            <strong>{g.name}</strong> · 广告组 {g.id} · 父活动 {g.parent} · 已载入关键词 {g.keywordCount??0} 条
            <p>{g.archived?'父活动已归档':g.checked?'归档查询未匹配，请在亚马逊后台核对父活动。':'父活动状态暂未核实，请重新读取。'}</p>
          </li>)}</ul>
        </details>}
        {data.metrics[1]?.more&&<p>广告组未全部载入，以下仅显示已读取的分组。</p>}
        {partial&&<p role="alert">活动未全部载入，仅显示前 {data.campaigns.length} 条。暂停预算导出与核对。</p>}
        <div className="flex flex-wrap gap-2">
          <input className="rounded border bg-background px-3 py-2 max-w-full" aria-label="筛选广告活动" placeholder="活动或广告组名称、编号" value={search} onChange={e=>{clear();setSearch(e.target.value)}}/>
          <select aria-label="投放状态" className="rounded border bg-background px-2" value={state} onChange={e=>{clear();setState(e.target.value)}}><option value="">全部状态</option><option>启用</option><option>暂停</option></select>
          <select aria-label="预算排序" className="rounded border bg-background px-2" value={sort} onChange={e=>setSort(e.target.value)}>
            <option value="">默认顺序</option><option value="desc">预算从高到低</option><option value="asc">预算从低到高</option>
          </select>
        </div>
        <div className="space-y-2 rounded-lg bg-muted p-3 text-sm">
          {budgetSource&&!expiredBudget&&<div aria-label="来源商品与活动预算" role="region" tabIndex={-1} ref={budgetPanel} className="space-y-1 rounded border bg-background p-3">
            <strong>{budgetSource.label} · {budgetSource.state}</strong>
            <p>活动 {budgetSource.campaign} · 广告组 {budgetSource.group} · 活动日预算 {budgetSource.cents===null?'不可试算':money(budgetSource.cents)}</p>
            <ReviewContext review={budgetSource.review}/>
            <p>日预算由整个活动共用。此处只列来源组商品，未改变筛选或试算勾选。</p>
            {budgetSource.review.origin&&<button type="button" className="mr-4 underline" onClick={()=>{
              const {origin,signal}=budgetSource.review
              setBudgetSource(undefined)
              if(signal.aborted||!origin?.isConnected||origin.disabled)return
              origin.focus({preventScroll:true})
              origin.scrollIntoView({block:'center'})
            }}>返回原搜索词待办</button>}
            <button type="button" className="underline" onClick={()=>setBudgetSource(undefined)}>关闭预算来源</button>
          </div>}
          <p>筛选内可核算日预算的启用活动 {eligible.length} 个 · 已选 {picked.size} 个</p>
          <div className="flex flex-wrap items-center gap-3">
            <label>日预算调整 (%) <input className="w-28 rounded border bg-background p-1" placeholder="如 -10" value={change} onChange={e=>setChange(e.target.value)}/></label>
            <label>筛选内日预算上限 ($) <input className="w-28 rounded border bg-background p-1" inputMode="decimal" value={limit} onChange={e=>setLimit(e.target.value)}/></label>
            <button type="button" disabled={!review||!!review.over} className="rounded bg-primary px-3 py-1 text-primary-foreground disabled:opacity-50" onClick={download}>导出预算复核单</button>
            <button type="button" className="underline" onClick={clear}>清空试算</button>
          </div>
          {plan?<p>筛选内日预算 {eligible.length?money(plan.before):'—'}{picked.size>0&&<> → {money(plan.after)}，变化 {money(plan.after-plan.before)}</>}</p>
            :<p role="alert">请输入大于 -100 的百分比，最多三位整数、两位小数。每项试算须至少一美分。</p>}
          {!partial&&picked.size>0&&plan&&<p role="status">{!review?'请填写正数上限并确认所选活动编号唯一有效。':review.over?'超出筛选上限 '+money(review.over)+'，请调整后再导出。':'剩余空间 '+money(review.cap-review.total)+'。复核单仅供人工核对。'}</p>}
          <p className="text-xs">仅本地试算，不修改亚马逊投放。暂停、非日预算及无效金额不计入，切换筛选会清空试算。</p>
        </div>
        <div className="max-h-96 overflow-auto"><table className="w-full text-sm text-left"><thead className="sticky top-0 bg-card"><tr>
          <th><input type="checkbox" aria-label="全选可试算活动" disabled={!eligible.length} checked={!!eligible.length&&picked.size===eligible.length} onChange={e=>pick(new Set(e.target.checked?eligible:[]))}/></th>
          <th>活动名称 / 广告组</th><th>状态</th><th className="text-right">预算（美元）</th><th className="text-right">试算日预算</th></tr></thead>
        <tbody>{rows.map((r,i)=><tr key={i} className="border-t">
          <td><input type="checkbox" aria-label={'试算 '+r.name} disabled={budgetCents(r)===null} checked={picked.has(r)} onChange={e=>{
            const next=new Set(picked)
            if(e.target.checked)next.add(r)
            else next.delete(r)
            pick(next)
          }}/></td>
          <td className="py-2 break-all">{r.name}<small className="block text-muted-foreground">{r.campaignId??'编号待核实'}</small>
            {r.campaignId&&links({campaign:r.campaignId,label:r.name})}
            {data.metrics[1]?.status!==200||!r.campaignId?<small>广告组暂不可核对</small>:
              r.groups?.length?<details key={r.campaignId}>
                <summary className="cursor-pointer text-primary">查看广告组（{r.groups.length}）</summary>
                <ul className="divide-y">{r.groups.map(g=><li className="py-2" key={g.id}>
                  <strong>{g.name}</strong> · {g.state} · 默认竞价 {g.bid===null?'—':'$'+g.bid.toFixed(2)}
                  <small className="block text-muted-foreground">{g.id}</small>
                  {r.campaignId&&links({campaign:r.campaignId,group:g.id,label:r.name+' / '+g.name})}
                </li>)}</ul>
              </details>:<small>未匹配到已载入的广告组</small>}
          </td><td className="whitespace-nowrap">{r.state}</td><td className="text-right whitespace-nowrap">{r.budget===null?'—':r.budget.toFixed(2)+(r.daily?' / 日':'')}</td>
          <td className="text-right">{plan?.proposals.has(r)?money(plan.proposals.get(r)!):'—'}</td></tr>)}</tbody></table></div>
        <p className="text-xs">当前显示 {rows.length} 条{data.metrics[0].more?'，活动未全部载入':''}。预算不代表实际花费。</p>
      </>}
    </>}
  </section>
}

function KeywordList({csvRow,data,pin,opener,baseline}:{csvRow:CsvRow;baseline?:KeywordSheet;opener:Ref<OpenScope>;pin:(value:KeywordSheet&{source?:SourceReview}|undefined)=>void;data:Awaited<ReturnType<typeof readUSAds>>}){
  const [query,search]=useState('')
  const [state,filter]=useState('')
  const [match,choose]=useState('')
  const [scope,focus]=useState<Scope>()
  const expired=useExpiredReview(scope?.review?.signal)
  const panel=useRef<HTMLDetailsElement>(null)
  const [page,go]=useState(0)
  const groups=new Map(data.campaigns.flatMap(c=>c.groups.map(g=>[g.id,{campaign:c.name,name:g.name}] as const)))
  const term=query.trim().toLowerCase()
  const [parent,setParent]=useState('')
  const sourceText=scope?.review?.term.trim().toLowerCase()
  const sameTextCount=sourceText?data.linkedKeywords.filter(k=>inScope(k,scope)&&k.text.trim().toLowerCase()===sourceText).length:0
  const candidates=data.linkedKeywords.filter(k=>{
    if(!inScope(k,scope)||(scope?.sameText&&k.text.trim().toLowerCase()!==sourceText))return false
    const group=groups.get(k.group)
    return (!state||k.state===state)&&(!match||k.match===match)&&
      [k.text,k.id,k.campaign,k.group,group?.campaign,group?.name].some(v=>v?.toLowerCase().includes(term))
  })
  const rows=candidates.filter(k=>!parent||k.parentState===parent)
  const size=25
  const [selected,select]=useState(new Set<string>())
  const current=rows.slice(page*size,(page+1)*size)
  const picked=rows.filter(k=>selected.has(k.id))
  const [rates,setRates]=useState<Record<string,string>>({})
  const [ceiling,cap]=useState('')
  const trial=(k:typeof rows[number])=>keywordTrial(k,rates[k.match]??'',ceiling)
  const preview=picked.map(trial)
  const eligible=preview.filter(p=>p.cents!==null).length
  function clearTrial(){setRates({});cap('')}
  function toggle(ids:string[],checked:boolean){
    const next=new Set(selected)
    for(const id of ids)checked?next.add(id):next.delete(id)
    select(next)
  }
  function exportTerms(){
    if(scope?.review?.signal.aborted||!picked.length)return
    const csv=[['用途','采集时间','活动编号','活动名称','广告组编号','广告组名称','关键词编号','关键词','匹配方式','关键词状态','上级状态','竞价 USD','试算调幅 %','竞价上限 USD','试算 USD','试算说明','人工决定','执行回执'],
      ...picked.map(k=>['人工复核',data.at,'ID:'+k.campaign,groups.get(k.group)?.campaign,'ID:'+k.group,
        groups.get(k.group)?.name,'ID:'+k.id,k.text,k.match,k.state,k.parentState,k.bid?.toFixed(2)??'',rates[k.match]??'',ceiling,
        trial(k).cents===null?'':(trial(k).cents!/100).toFixed(2),trial(k).reason,'',''])]
      .map(reviewRows(csvRow,scope?.review)).join('\r\n')
    const lines=picked.flatMap((k,i)=>{
      const expected=preview[i].cents
      return expected===null?[]:[{...k,expected}]
    })
    if(!confirmBaseline('关键词竞价',baseline,lines.length))return
    saveCsv(csv,'US-SP-keyword-review.csv')
    if(lines.length)pin({at:data.at,lines,source:sourceOf(scope)})
  }
  const issues=data.keywordIssues
  function open(next?:Scope){
    if(selected.size&&!window.confirm('切换范围将清空当前勾选与试算，确认继续？'))return
    focus(next)
    search('');filter('');choose('');setParent('');go(0);select(new Set());clearTrial()
    if(panel.current){
      panel.current.open=true
      panel.current.scrollIntoView({block:'start'})
    }
  }
  useImperativeHandle(opener,()=>open)
  return <details ref={panel} className="scroll-mt-24 rounded-lg border p-3 text-sm">
    <summary className="cursor-pointer font-medium">实时关键词 · 已关联 {data.linkedKeywords.length} 条</summary>
    {scope&&<div className="my-2 flex flex-wrap gap-3 rounded bg-muted p-2">
      {expired?<strong role="status">来源报告已切换，旧复核单已停止导出。请从当前待办重新进入。</strong>:scope.review&&<ReviewContext review={scope.review}/>}
      <span>当前范围 · {scope.label}（{scope.group??scope.campaign}）</span>
      {scope.review&&<button type="button" className="underline" disabled={expired||!sameTextCount}
        onClick={()=>open({...scope,sameText:!scope.sameText})}>
        {scope.sameText?'恢复本组全部关键词':sameTextCount?'仅看同文本关键词（'+sameTextCount+'）':'本组未找到同文本关键词'}
      </button>}
      <button type="button" className="underline" onClick={()=>open()}>返回全部关键词</button>
    </div>}
    <p className="my-2">已载入 {data.metrics[2].loaded} 条，未核实归属或字段不完整 {data.metrics[2].loaded-data.linkedKeywords.length} 条。仅显示活动和广告组均匹配的关键词。状态为关键词自身设置。上级暂停或未知时跳过试算。</p>
    {issues&&data.metrics[2].loaded>data.linkedKeywords.length&&<p>活动未载入 {issues.missingCampaign} · 广告组未载入 {issues.missingGroup} · 归属冲突 {issues.conflict} · 字段异常 {issues.invalid}</p>}
    <div className="flex flex-wrap gap-2">
      <input aria-label="搜索实时关键词"  placeholder="关键词、活动、广告组或编号" className="w-64 max-w-full rounded border bg-background p-2" value={query} onChange={e=>{search(e.target.value);go(0);select(new Set());clearTrial()}}/>
      <ParentFilter label="关键词" rows={candidates} value={parent} change={v=>{setParent(v);go(0);select(new Set());clearTrial()}}/>
      <select aria-label="实时关键词状态"  className="rounded border bg-background" value={state} onChange={e=>{filter(e.target.value);go(0);select(new Set());clearTrial()}}><option value="">全部状态</option><option>启用</option><option>暂停</option><option>未知</option></select>
      <select aria-label="实时关键词匹配方式" className="rounded border bg-background" value={match} onChange={e=>{choose(e.target.value);go(0);select(new Set());clearTrial()}}><option value="">全部匹配方式</option><option>精准</option><option>词组</option><option>广泛</option><option>未知</option></select>
    </div>
    <div className="my-2 flex flex-wrap gap-3">
      <span>筛选结果 {rows.length} 条 · 第 {page+1} / {Math.max(1,Math.ceil(rows.length/size))} 页</span>
      <button disabled={!page} className="underline disabled:opacity-40" onClick={()=>go(page-1)}>上一页关键词</button>
      <button disabled={(page+1)*size>=rows.length} className="underline disabled:opacity-40" onClick={()=>go(page+1)}>下一页关键词</button>
    </div>
    <div className="my-2 flex flex-wrap gap-3">
      <button className="underline" onClick={()=>select(new Set(rows.map(k=>k.id)))}>全选筛选结果（{rows.length}）</button>
      <button className="underline" onClick={()=>{select(new Set());clearTrial()}}>清空关键词选择</button>
      <button className="text-primary underline disabled:opacity-50" disabled={expired||!picked.length} onClick={exportTerms}>导出关键词复核单（{picked.length}）</button>
      <small>跨页保留选择，切换筛选清空。仅供人工复核。</small>
    </div>
    {picked.length>0&&<div className="my-3 space-y-2 rounded bg-muted p-3">
      <p>已选 {picked.length} 条 · 可试算 {eligible} 条 · 未试算或需核对 {picked.length-eligible} 条</p>
      <div className="flex flex-wrap gap-3">
        {['精准','词组','广泛'].map(m=><label key={m}>{m}调幅 (%)
          <input className="ml-1 w-20 rounded border bg-background p-1" placeholder="如 -10" value={rates[m]??''} onChange={e=>setRates({...rates,[m]:e.target.value})}/>
        </label>)}
        <label>单次竞价上限 ($)<input className="ml-1 w-20 rounded border bg-background p-1" value={ceiling} onChange={e=>cap(e.target.value)}/></label>
        <button className="underline" onClick={clearTrial}>重置关键词试算</button>
      </div>
      <p>仅对已勾选且启用的关键词按输入比例试算，留空跳过。超限不生成金额，复核单保留原因。未核对库存与利润，不代表调价建议。</p>
    </div>}
    <div className="max-h-96 overflow-auto"><table className="w-full text-left">
      <thead className="sticky top-0 bg-card"><tr><th><input type="checkbox" aria-label="全选本页关键词" checked={current.length>0&&current.every(k=>selected.has(k.id))} onChange={e=>toggle(current.map(k=>k.id),e.target.checked)}/></th><th>关键词 / 编号</th><th>活动 / 广告组</th><th>匹配</th><th>状态</th><th>竞价 USD</th><th>试算 USD</th></tr></thead>
      <tbody>{current.map(k=><tr className="border-t" key={k.id}>
        <td><input type="checkbox" aria-label={'选择关键词 '+k.id} checked={selected.has(k.id)} onChange={e=>toggle([k.id],e.target.checked)}/></td>
        <td className="break-all py-2">{k.text}<small className="block">{k.id}</small></td>
        <td className="break-all">{groups.get(k.group)?.campaign}<small className="block">{groups.get(k.group)?.name}</small></td>
        <td>{k.match}</td><td>{k.state}<small className={k.parentState==='上级启用'?'block text-muted-foreground':'block text-amber-700'}>{k.parentState}</small></td><td>{k.bid?.toFixed(2)??'—'}</td>
        <td>{!selected.has(k.id)?'—':trial(k).cents===null?trial(k).reason:(trial(k).cents!/100).toFixed(2)}</td>
      </tr>)}</tbody>
    </table></div>
  </details>
}

  function saveCsv(csv:string,filename:string){
    const url=URL.createObjectURL(new Blob(['\uFEFF',csv],{type:'text/csv;charset=utf-8'}))
    const link=document.createElement('a')
    link.href=url
    link.download=filename
    link.click()
    setTimeout(()=>URL.revokeObjectURL(url),1000)
  }

export function BidCheck({csvRow,rows,before,after,target=false,onCount,onReceipts,receiptRows,source}:{receiptRows?:Ref<ReceiptRows>;source?:SourceReview;onReceipts?:(n:number)=>void;onCount?:(n:number)=>void;csvRow:CsvRow;target?:boolean;rows:NonNullable<ReturnType<typeof reconcileKeywords>>;before:string;after:string}){
  const [only,setOnly]=useState(false)
  const issues=rows.filter(r=>r.difference!==0)
  const unknown=issues.filter(r=>r.difference===null).length
  const higher=issues.filter(r=>r.difference!==null&&r.difference>0).length
  const [reason,setReason]=useState('')
  const [page,setPage]=useState(1)
  const [query,setQuery]=useState('')
  const needle=query.trim().toLowerCase()
  const scoped=(only?issues:rows).filter(r=>!needle||[r.text,r.id,r.group,r.campaign,r.match].some(s=>s.toLowerCase().includes(needle)))
  const reasons=new Map<string,number>()
  for(const row of scoped)reasons.set(row.status,(reasons.get(row.status)??0)+1)
  if(reason&&!reasons.has(reason))reasons.set(reason,0)
  const [receipts,setReceipts]=useState(new Map<string,string>())
  const [receiptScope,setReceiptScope]=useState('')
  function warning(r:typeof rows[number]){
    const result=receipts.get(r.id)
    if(result!=='已人工执行'&&result!=='保留原竞价')return ''
    if(r.actual===null)return '当前竞价不可比，请复核'
    if(result==='已人工执行'&&r.difference!==0)return '当前竞价与试算不符'
    if(result==='保留原竞价'&&r.actual/100!==r.bid)return '当前竞价与原竞价不符'
    return ''
  }
  const conflicts=rows.filter(warning).length
  const visible=(reason?scoped.filter(r=>r.status===reason):scoped).filter(r=>
    !receiptScope||(receiptScope==='回执待核对'?!!warning(r):receiptScope===(receipts.get(r.id)??'未填写')))
  const pages=Math.max(1,Math.ceil(visible.length/100))
  const label=target?'定向':'关键词'
  const usd=(v:number|null)=>v===null?'':(v/100).toFixed(2)
  const [picked,setPicked]=useState(new Set<string>())
  useLayoutEffect(()=>{if(page>pages)setPage(pages)},[page,pages])
  const pageRows=visible.slice((page-1)*100,page*100)
  const selected=visible.filter(r=>picked.has(r.id))
  useLayoutEffect(()=>{
    onCount?.(selected.length)
    return ()=>onCount?.(0)
  },[onCount,selected.length])
  function resetScope(){setPage(1);setPicked(new Set())}
  function select(items:typeof rows,checked:boolean){
    setPicked(previous=>{
      const next=new Set(previous)
      for(const item of items)checked?next.add(item.id):next.delete(item.id)
      return next
    })
  }
  useLayoutEffect(()=>{
    onReceipts?.(receipts.size)
    return ()=>onReceipts?.(0)
  },[onReceipts,receipts.size])
  function mark(items:typeof rows,value:string,onlyBlank=false){
    if(receiptScope)setPicked(new Set())
    setReceipts(prior=>{
      const next=new Map(prior)
      for(const r of items){
        if(onlyBlank&&next.has(r.id))continue
        if(value)next.set(r.id,value)
        else next.delete(r.id)
      }
      return next
    })
  }
  const filled=rows.filter(r=>receipts.has(r.id))
  useImperativeHandle(receiptRows,()=>()=>filled.map(r=>[label,before,after,'ID:'+r.campaign,'ID:'+r.group,'ID:'+r.id,
    r.text,r.match,r.bid?.toFixed(2),usd(r.expected),usd(r.actual),r.currentState,r.status,receipts.get(r.id),warning(r),
    source?.term,source?.from,source?.to]))
  function exportRows(selectedOnly=false,allFilled=false){
    const output=allFilled?filled:selectedOnly?selected:visible
    if(!output.length)return
    const csv=[['基准时间','核对时间','核对范围','结果筛选','查询条件','筛选条数','导出范围','导出条数','活动编号','组编号',target?'定向编号':'关键词编号',target?'定向条件':'关键词',target?'类型':'匹配','原竞价 USD','试算 USD','当前 USD','差额 USD','原状态','原上级状态','当前状态','当前上级状态','核对结果','回执筛选','回执核对提示','人工回执'],
      ...output.map(r=>[before,after,allFilled?'全部':only?'仅待核实':'全部',allFilled?'全部结果':reason||'全部结果',allFilled?'':query.trim(),allFilled?rows.length:visible.length,allFilled?'全部已填回执':selectedOnly?'勾选项':'筛选全部',output.length,'ID:'+r.campaign,'ID:'+r.group,'ID:'+r.id,r.text,r.match,r.bid?.toFixed(2),usd(r.expected),usd(r.actual),usd(r.difference),r.state,r.parentState,r.currentState,r.currentParentState,r.status,allFilled?'已填写':receiptScope||'全部回执',warning(r),receipts.get(r.id)??'未填写'])]
      .map(csvRow).join('\r\n')
    saveCsv(csv,allFilled?(target?'US-SP-target-receipts.csv':'US-SP-keyword-receipts.csv'):target?'US-SP-target-check.csv':'US-SP-keyword-check.csv')
  }
  return <div className="space-y-2">
    <p>符合试算 {rows.length-issues.length} 条 · 待核实 {issues.length} 条 · {new Date(after).toLocaleString()}</p>
    <p>待核实项中，当前竞价高于试算 {higher} 条，低于试算 {issues.length-unknown-higher} 条，无法比较 {unknown} 条。暂停或归属变化不按零竞价计算。</p>
    <input className="mr-3 max-w-full rounded border bg-background p-1" aria-label={label+'竞价核对搜索'}
      value={query} maxLength={256} placeholder="内容、匹配类型或活动 / 组 / 项目编号"
      onChange={e=>{setQuery(e.target.value);resetScope()}}/>
    <label><input type="checkbox" checked={only} onChange={e=>{setOnly(e.target.checked);setReason('');resetScope()}}/> 仅看{target?'定向':''}竞价待核实项</label>
    <select aria-label={label+'竞价核对结果筛选'} className="ml-3 rounded border bg-background p-1" value={reason}
      onChange={e=>{setReason(e.target.value);resetScope()}}>
      <option value="">全部结果（{scoped.length}）</option>
      {[...reasons].map(([status,count])=><option key={status} value={status}>{status}（{count}）</option>)}
    </select>
    <select className="ml-3 rounded border bg-background p-1" aria-label={label+'竞价回执筛选'} value={receiptScope}
      onChange={e=>{setReceiptScope(e.target.value);resetScope()}}>
      <option value="">全部回执</option>
      {['未填写','回执待核对','已人工执行','保留原竞价','暂缓处理','需再核实'].map(v=><option key={v}>{v}</option>)}
    </select>
    {!!conflicts&&<button className="ml-3 underline" onClick={()=>{
      setQuery('');setOnly(false);setReason('');setReceiptScope('回执待核对');resetScope()
    }}>查看全部{label}待核对回执（{conflicts}）</button>}
    <button className="ml-3 underline" disabled={!visible.length} onClick={()=>exportRows()}>导出{target?'定向':''}竞价核对结果（{visible.length}）</button>
    <div className="flex flex-wrap items-center gap-3">
      <label><input type="checkbox" checked={!!pageRows.length&&pageRows.every(r=>picked.has(r.id))}
        disabled={!pageRows.length} onChange={e=>select(pageRows,e.target.checked)}/> 全选本页{label}核对项</label>
      <button className="underline" disabled={!visible.length} onClick={()=>select(visible,true)}>选择全部筛选项（{visible.length}）</button>
      <button className="underline" disabled={!selected.length} onClick={()=>setPicked(new Set())}>清空{label}核对勾选</button>
      <button className="underline" disabled={!selected.length} onClick={()=>exportRows(true)}>导出勾选{label}核对项（{selected.length}）</button>
      <button className="underline" disabled={!selected.some(r=>!receipts.has(r.id))} onClick={()=>mark(selected,'需再核实',true)}>勾选未填项标为需再核实</button>
      <button className="underline" disabled={!filled.length} onClick={()=>exportRows(false,true)}>导出全部{label}回执（{filled.length}）</button>
      <span>翻页保留勾选，更改筛选会清空勾选。人工回执跨筛选保留，离开前请导出。仅导出，不修改投放。</span>
    </div>
    <div className="max-h-64 overflow-auto"><table className="w-full text-left">
      <thead className="sticky top-0 bg-card"><tr><th>勾选</th><th>{target?'定向':'关键词'} / 编号</th><th>原状态 / 上级</th><th>当前状态 / 上级</th><th>原竞价</th><th>试算</th><th>当前</th><th>差额 USD</th><th>结果</th><th>人工回执</th></tr></thead>
      <tbody>{pageRows.map(r=><tr key={r.id}>
        <td><input type="checkbox" aria-label={'勾选'+label+'核对项 '+r.id} checked={picked.has(r.id)}
          onChange={e=>select([r],e.target.checked)}/></td><td><span>{r.text} · {r.id}</span><small className="block">活动 {r.campaign} / 组 {r.group} · {r.match}</small></td>
        <td>{r.state} / {r.parentState}</td><td>{r.currentState??'—'} / {r.currentParentState??'—'}</td>
        <td>{r.bid?.toFixed(2)}</td>
        <td>{usd(r.expected)}</td><td>{usd(r.actual)||'—'}</td><td>{usd(r.difference)||'—'}</td><td>{r.status}</td>
        <td><select aria-label={label+'竞价回执 '+r.id} value={receipts.get(r.id)??''} onChange={e=>mark([r],e.target.value)}>
          <option value="">未填写</option>{['已人工执行','保留原竞价','暂缓处理','需再核实'].map(v=><option key={v}>{v}</option>)}
        </select>{warning(r)&&<p className="text-amber-700">{warning(r)}</p>}</td></tr>)}</tbody>
    </table></div>
    {!visible.length&&<p>没有符合条件的核对项。</p>}
    {pages>1&&<div className="flex flex-wrap gap-3">
      <button disabled={page===1} onClick={()=>setPage(page-1)}>上一页{label}核对</button>
      <span>第 {page} / {pages} 页 · 导出包含全部筛选结果</span>
      <button disabled={page===pages} onClick={()=>setPage(page+1)}>下一页{label}核对</button>
    </div>}
  </div>
}

function TargetList({csvRow,data,pin,opener,baseline}:{csvRow:CsvRow;baseline?:TargetSheet;opener:Ref<OpenScope>;pin:(sheet:TargetSheet&{source?:SourceReview}|undefined)=>void;data:Awaited<ReturnType<typeof readUSAds>>}){
  const [term,search]=useState('')
  const [kind,choose]=useState('')
  const [state,filter]=useState('')
  const [scope,focus]=useState<Scope>()
  const expired=useExpiredReview(scope?.review?.signal)
  const panel=useRef<HTMLDetailsElement>(null)
  const [page,go]=useState(0)
  const groups=new Map(data.campaigns.flatMap(c=>c.groups.map(g=>[g.id,{campaign:c.name,name:g.name}] as const)))
  const query=term.trim().toLowerCase()
  const [category,setCategory]=useState('')
  const [parent,setParent]=useState('')
  const candidates=data.linkedTargets.filter(r=>inScope(r,scope)&&(!kind||kind===r.kind)&&(!state||state===r.state)&&
    [r.id,r.campaign,r.group,r.expression,targetLabel(r.expression),groups.get(r.group)?.campaign,groups.get(r.group)?.name].some(v=>v?.toLowerCase().includes(query)))
  const matched=candidates.filter(r=>!parent||r.parentState===parent)
  const categories=targetSummary(matched)
  const rows=matched.filter(r=>!category||targetLabel(r.expression)===category)
  const size=25
  const issues=data.targetIssues
  const [selected,pick]=useState(new Set<string>())
  const [decision,decide]=useState('')
  const [note,setNote]=useState('')
  const current=rows.slice(page*size,(page+1)*size)
  const chosen=rows.filter(r=>selected.has(r.id))
  const [rates,setRates]=useState<Record<string,string>>({})
  const [limit,setLimit]=useState('')
  const trialRows=new Map(chosen.map(row=>{
    const label=targetLabel(row.expression)
    return [row.id,targetTrial(row,label,rates[label]??'',limit)]
  }))
  const ready=[...trialRows.values()].filter(r=>r.cents!==null).length
  function trialValue(id:string){
    const cents=trialRows.get(id)?.cents
    return cents==null?'':(cents/100).toFixed(2)
  }
  function toggle(ids:string[],checked:boolean){
    const next=new Set(selected)
    for(const id of ids)checked?next.add(id):next.delete(id)
    pick(next)
    decide('')
    setNote('');setRates({});setLimit('')
  }
  function resetSelection(){
    pick(new Set())
    decide('')
    setNote('');setRates({});setLimit('')
  }
  function download(selectedOnly=false){
    if(scope?.review?.signal.aborted)return
    const source=selectedOnly?chosen:rows
    if(!source.length)return
    const csv=[['用途','采集时间','活动编号','活动名称','广告组编号','广告组名称','定向编号','类型','条件分类','定向条件','状态','上级状态','竞价 USD','调幅 %','竞价上限 USD','试算 USD','试算说明','人工决定','复核备注','执行回执'],
      ...source.map(r=>['人工复核',data.at,'ID:'+r.campaign,groups.get(r.group)?.campaign,'ID:'+r.group,groups.get(r.group)?.name,
        'ID:'+r.id,r.kind,targetLabel(r.expression),r.expression,r.state,r.parentState,r.bid?.toFixed(2)??'',selectedOnly?rates[targetLabel(r.expression)]??'':'',
        selectedOnly?limit:'',selectedOnly?trialValue(r.id):'',selectedOnly?trialRows.get(r.id)?.reason:'',selectedOnly?decision:'',selectedOnly?note.trim():'',''])]
      .map(reviewRows(csvRow,scope?.review)).join('\r\n')
    const lines=selectedOnly?source.flatMap(r=>{
      const expected=trialRows.get(r.id)?.cents
      return expected==null?[]:[{...r,expected}]
    }):[]
    if(!confirmBaseline('定向竞价',baseline,lines.length))return
    saveCsv(csv,selectedOnly?'US-SP-target-selected.csv':'US-SP-target-review.csv')
    if(lines.length)pin({at:data.at,lines,source:sourceOf(scope)})
  }
  function open(next?:Scope){
    if(selected.size&&!window.confirm('切换范围将清空当前勾选与试算，确认继续？'))return
    focus(next)
    search('');filter('');choose('');setParent('');setCategory('');go(0);resetSelection()
    if(panel.current){
      panel.current.open=true
      panel.current.scrollIntoView({block:'start'})
    }
  }
  useImperativeHandle(opener,()=>open)
  return <details ref={panel} className="scroll-mt-24 rounded-lg border p-3 text-sm">
    <summary className="cursor-pointer font-medium">实时定向 · 已关联 {data.linkedTargets.length} 条</summary>
    {scope&&<div className="my-2 flex flex-wrap gap-3 rounded bg-muted p-2">
      {expired?<strong role="status">来源报告已切换，旧复核单已停止导出。请从当前待办重新进入。</strong>:scope.review&&<ReviewContext review={scope.review}/>}
      <span>当前范围 · {scope.label}（{scope.group??scope.campaign}）</span>
      <button type="button" className="underline" onClick={()=>open()}>返回全部定向</button>
    </div>}
    <p className="my-2">已载入 {data.metrics[3].loaded} 条 · 活动未载入 {issues.missingCampaign} · 广告组未载入 {issues.missingGroup} · 归属冲突 {issues.conflict} · 字段异常 {issues.invalid}</p>
    <div className="flex flex-wrap gap-2">
      <input className="w-64 max-w-full rounded border bg-background p-2" aria-label="搜索实时定向" placeholder="ASIN、定向条件、活动或广告组" value={term} onChange={e=>{search(e.target.value);go(0);resetSelection();setCategory('')}}/>
      <select aria-label="实时定向类型" className="rounded border bg-background" value={kind} onChange={e=>{choose(e.target.value);go(0);resetSelection();setCategory('')}}><option value="">全部类型</option><option>自动</option><option>手动</option><option>未知</option></select>
      <ParentFilter label="定向" rows={candidates} value={parent} change={v=>{setParent(v);go(0);resetSelection();setCategory('')}}/>
      <select aria-label="实时定向状态"  className="rounded border bg-background" value={state} onChange={e=>{filter(e.target.value);go(0);resetSelection();setCategory('')}}><option value="">全部状态</option><option>启用</option><option>暂停</option><option>未知</option></select>
      <button className="underline disabled:opacity-50" disabled={expired||!rows.length} onClick={()=>download()}>导出定向复核单（{rows.length}）</button>
    </div>
    <div className="my-2 flex flex-wrap gap-3">
      <span>按首项条件归类，每个定向仅计一次。数量按定向自身状态统计。</span>
      <button className="rounded border px-2 aria-pressed:bg-muted" aria-pressed={!category} onClick={()=>{setCategory('');go(0);resetSelection()}}>全部条件（{matched.length}）</button>
      {categories.map(([label,count])=><button key={label} className="rounded border px-2 py-1 text-left aria-pressed:bg-primary aria-pressed:text-primary-foreground" aria-pressed={category===label}
        onClick={()=>{setCategory(label);go(0);resetSelection()}}>{label}（{count.total}）<small className="block">启用 {count.enabled} · 暂停 {count.paused}</small></button>)}
    </div>
    <div className="my-2 flex flex-wrap gap-3">
      <button className="underline" onClick={()=>toggle(rows.map(r=>r.id),true)}>全选筛选内定向（{rows.length}）</button>
      <button className="underline" onClick={resetSelection}>清空定向选择</button>
      <span>定向第 {page+1} / {Math.max(1,Math.ceil(rows.length/size))} 页</span>
      <button disabled={!page} onClick={()=>go(page-1)}>上一页定向</button>
      <button disabled={(page+1)*size>=rows.length} onClick={()=>go(page+1)}>下一页定向</button>
      <small>导出当前筛选的全部已关联项，仅供人工复核。</small>
    </div>
    {chosen.length>0&&<div className="my-3 space-y-2 rounded bg-muted p-3">
      <p>已选 {chosen.length} 项 · 启用 {chosen.filter(r=>r.state==='启用').length} · 暂停 {chosen.filter(r=>r.state==='暂停').length}</p>
      <div className="flex flex-wrap gap-2">
        {targetSummary(chosen).filter(([label])=>label!=='其他条件').map(([label,count])=>
          <label key={label}>{label}调幅 (%) · {count.total} 项
            <input className="ml-1 w-20 rounded border bg-background p-1" value={rates[label]??''} placeholder="如 -10" onChange={e=>setRates({...rates,[label]:e.target.value})}/>
          </label>)}
        <label>定向竞价上限 ($)<input className="ml-1 w-20 rounded border bg-background p-1" value={limit} onChange={e=>setLimit(e.target.value)}/></label>
      </div>
      <p>定向试算 {ready} 项 · 跳过 {chosen.length-ready} 项。留空不调整，暂停、超限和缺少明确竞价时不生成金额。</p>
      <div className="flex flex-wrap gap-2">
        <select aria-label="定向复核决定"  value={decision} className="rounded border bg-background" onChange={e=>decide(e.target.value)}>
          <option value="">待复核</option><option>继续观察</option><option>复查竞价</option><option>考虑暂停</option><option>考虑恢复</option>
        </select>
        <input aria-label="定向复核备注" className="rounded border bg-background p-2" placeholder="备注（选填）" maxLength={300} value={note} onChange={e=>setNote(e.target.value)}/>
        <button className="underline" disabled={expired} onClick={()=>download(true)}>导出已选定向（{chosen.length}）</button>
      </div>
      <p className="text-xs">决定与备注仅写入已选清单。翻页保留选择，改变勾选会重置试算、决定和备注，筛选或刷新会清空选择。不会更改投放。</p>
    </div>}
    <div className="max-h-96 overflow-auto"><table className="w-full text-left">
      <thead className="sticky top-0 bg-card"><tr><th><input type="checkbox" aria-label="全选本页定向" checked={!!current.length&&current.every(r=>selected.has(r.id))} onChange={e=>toggle(current.map(r=>r.id),e.target.checked)}/></th><th>定向条件 / 编号</th><th>活动 / 广告组</th><th>类型</th><th>状态</th><th>竞价 USD</th><th>试算 USD</th></tr></thead>
      <tbody>{current.map(r=><tr key={r.id} className="border-t">
        <td><input type="checkbox" aria-label={'选择定向 '+r.id} checked={selected.has(r.id)} onChange={e=>toggle([r.id],e.target.checked)}/></td>
        <td className="break-all py-2"><strong>{targetLabel(r.expression)}</strong><small className="block">{r.expression}</small><small className="block">{r.id}</small></td>
        <td>{groups.get(r.group)?.campaign}<small className="block">{groups.get(r.group)?.name}</small></td>
        <td>{r.kind}</td><td>{r.state}<small className={r.parentState==='上级启用'?'block text-muted-foreground':'block text-amber-700'}>{r.parentState}</small></td><td>{r.bid?.toFixed(2)??'—'}</td>
        <td>{trialValue(r.id)||trialRows.get(r.id)?.reason||'—'}</td>
      </tr>)}</tbody>
    </table></div>
  </details>
}

function ParentFilter({label,rows,value,change}:{label:string;rows:{parentState:string;state:string}[];value:string;change:(v:string)=>void}){
  const blocked=rows.filter(r=>r.state==='启用'&&r.parentState!=='上级启用').length
  return <>
    <select aria-label={label+'上级状态'} className="rounded border bg-background" value={value} onChange={e=>change(e.target.value)}>
      <option value="">全部上级状态（{rows.length}）</option>
      {['上级启用','活动暂停','广告组暂停','上级状态未知'].map(s=>
        <option value={s} key={s}>{s}（{rows.filter(r=>r.parentState===s).length}）</option>)}
    </select>
    {blocked>0&&<p className="order-last w-full text-amber-700">上级筛选前，有 {blocked} 个{label}自身启用，但上级暂停或状态未知，已排除在竞价试算外。</p>}
  </>
}

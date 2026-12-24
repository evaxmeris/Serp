'use client'

import {receiptRank,receiptSorts,type ReceiptSort,reviewHint,reviewCsv,decisions,recordDecisions,type ReviewDraft} from '@/lib/ads/term-review'
import type {OrderPeriod} from '@/lib/ads/report-timing'
import {useEffect,useState,useImperativeHandle,type Ref} from 'react'
import {useQuery,useQueryClient} from '@tanstack/react-query'
import {TermPerformanceFilter} from './TermPerformanceFilter'
import {matchesPerformance,type PerformanceFilter} from '@/lib/ads/term-review'
import {AdsApiError,useAdsReports} from '@/hooks/use-ads'
import {exactReviewCandidate,compareTermVersions,targetGap,signal,conversionLabel,termAmounts,selectedTermSummary,type termInsights,type TermItem} from '@/lib/ads/term-insights'
import {fmtMoney,fmtPct,ReportUpdates,ReportPager,reportOwnerLabel} from './shared'

const field='rounded-md border bg-background px-3 py-2 text-sm max-w-full'

// 以报告为边界，切换时销毁旧报表的归因确认与筛选。
export function TermExplorer({accountId,accountVersion,openReport}:{accountId:string;accountVersion?:string;openReport?:Ref<(id:string)=>void>}){
  const cache=useQueryClient()
  const [page,setPage]=useState(1)
  const [accessLost,setAccessLost]=useState(false)
  const reports=useAdsReports({page,accountId,reportType:'SEARCH_TERM',limit:100},{accountVersion})
  const [id,setId]=useState('')
  useImperativeHandle(openReport,()=>reportId=>{
    if(!/^sp_[a-f0-9]{64}$/.test(reportId))return
    setId(reportId)
    document.getElementById('term-history')?.focus()
  },[])
  const list=reports.data?.items??[]
  const current=reports.isError?undefined:list.find(r=>r.binding!=='mismatch'&&(!id||r.id===id))
  const displaced=!!id&&reports.isSuccess&&!list.some(r=>r.id===id)
  const original=useAdsReports({accountId,reportId:id||undefined,reportType:'SEARCH_TERM',limit:1},
    {accountVersion,enabled:displaced})
  const previous=displaced&&original.isSuccess&&!original.isFetching?
    original.data.items.find(r=>r.id===id&&r.accountId===accountId&&r.binding!=='mismatch'):undefined
  const selected=current??previous
  const locating=displaced&&original.isFetching
  const shownId=selected?.id??(locating?id:'')
  // 记住首次展示的报告，窗口重新聚焦或后台刷新时不自动切换复核对象。
  useEffect(()=>{
    if(!id&&current?.id)setId(current.id)
  },[id,current?.id])
  if(accessLost)return <div role="alert">广告账户或权限已变化，已关闭复核内容。<button type="button" className="underline" onClick={()=>window.location.reload()}>重新加载账户</button></div>
  return <section className="min-w-0 space-y-4 rounded-xl border bg-card p-4">
    <h2 tabIndex={-1} id="term-history" className="scroll-mt-24 font-semibold">搜索词分析 · 美国站 USD</h2>
    {reports.isSuccess&&<ReportUpdates page={page} onBlocked={()=>{setAccessLost(true)}} accountId={accountId} accountVersion={accountVersion} firstId={list[0]?.id}
      refresh={async()=>{
        if(current)setId(current.id)
        await reports.refetch()
        await cache.invalidateQueries({predicate:({queryKey:[name,key]})=>{
          if(name!=='ads-reports'||typeof key!=='string')return false
          const params=new URLSearchParams(key)
          return params.get('accountId')===accountId&&params.has('startDate')
        }})
      }}/>}
    <ReportPager label="搜索词历史"  page={page} pages={reports.data?.pagination.totalPages??0} change={n=>{setId('');setPage(n)}}/>
    {reports.isError?<button onClick={()=>reports.refetch()}>读取失败，点击重试</button>
      :reports.isLoading?<p>正在读取搜索词报告…</p>
      :!list.length&&!previous?<p>本页暂无搜索词报告。</p>
      :<select aria-label="搜索词报告" className={field} value={selected?.id??''} onChange={e=>setId(e.target.value)}>
        {previous&&<option value={previous.id}>原版本 · {reportOwnerLabel(previous)} · {previous.originalName}</option>}
        {!selected&&<option disabled value="">请选择归属可核验的报告</option>}
        {list.map(r=><option key={r.id} disabled={r.binding==='mismatch'} value={r.id}>{reportOwnerLabel(r)} · {r.startDate?.slice(0,10)} 至 {r.endDate?.slice(0,10)} · {r.originalName} · {new Date(r.createdAt).toLocaleString()}</option>)}
      </select>}
    {id&&!current&&reports.isSuccess&&<p role="status">{previous?
      '原报告已移出本页，仍显示原版本 · '+previous.originalName+' · '+reportOwnerLabel(previous):
      displaced&&original.isFetching?'正在重新核对原报告…':'原报告已不可用或归属变化，请重新选择。'}</p>}
    {list.some(r=>r.binding==='mismatch')&&<p>已停用与当前广告账户不符的历史版本。请核对站点绑定。</p>}
    <div hidden={locating}>{shownId&&<Results key={JSON.stringify([shownId,accountVersion])} accountVersion={accountVersion} accountId={accountId} reportId={shownId}/>}</div>
  </section>
}

export function OrderCoverage({aligned}:{aligned:OrderPeriod}){
  if(!Number.isInteger(aligned.sampled))return null
  const outside=aligned.otherStatuses
  const reviewed=aligned.periodSampled??aligned.sampled
  return <div className="rounded-md border p-3 text-sm">
        ERP 已记录的同期店铺已发货 {aligned.shipped} 单，最近 100 单利润核对样本包含其中 {aligned.sampled} 单。
        <span className="block">利润样本只取已绑定店铺、卖家身份相符且状态为 SHIPPED 的本地记录。抽样覆盖率不代表亚马逊订单已全部同步。</span>
        {outside&&<details className="my-2">
          <summary className="cursor-pointer font-medium">另有 {Object.values(outside).reduce((sum,n)=>sum+n,0)} 单因订单状态未纳入利润抽样</summary>
          <p>待付款 {outside.payment} 单，待发货 {outside.shipment} 单，部分发货 {outside.partial} 单，已送达 {outside.delivered} 单，已取消 {outside.cancelled} 单，异常 {outside.exception} 单，其他 {outside.other} 单。</p>
          {(outside.delivered>0||outside.partial>0)&&<p>请单独核对已送达和部分发货订单的收入、费用及已发数量，避免漏计或重复计算。</p>}
        </details>}
        {aligned.daily&&<details className="my-2">
          <summary className="cursor-pointer font-medium">逐日核对美西下单日期 · {aligned.daily.filter(d=>!d.local).length} 天无本地已发货记录</summary>
          <table className="w-full text-right tabular-nums"><thead><tr><th className="text-left">日期</th><th>本地已发货</th><th>期间样本</th><th>未抽查</th></tr></thead>
            <tbody>{aligned.daily.map(d=><tr key={d.day} className="border-t"><th className="text-left">{d.day}</th><td>{d.local||'无记录'}</td><td>{d.reviewed}</td><td>{d.local-d.reviewed}</td></tr>)}</tbody>
          </table>
          <p>无记录可能是未同步、归属未确认或尚未发货，请与卖家后台核对。</p>
        </details>}
        {aligned.shipped>aligned.sampled&&<strong className="text-amber-700">未纳入样本 {aligned.shipped-aligned.sampled} 单，不能用样本代表整期。</strong>}
        {aligned.periodSampled!==undefined&&aligned.shipped>0&&aligned.batches&&<strong className="block">
          按期间抽样覆盖 {(100*reviewed/aligned.shipped).toFixed(1)}%（{reviewed}/{aligned.shipped} 单），其中单批且 SKU 数量核对通过 {aligned.batches.quantityMatched} 单。
          {aligned.shipped>reviewed&&'其余订单未抽查，不能据此推算整期利润。'}
        </strong>}
        {aligned.batches&&reviewed>0&&<span className="block">
          {aligned.periodSampled!==undefined&&<strong>按报告期间另取最近 {reviewed} 单，期间内有 {aligned.shipped-reviewed} 单未纳入本次抽样。两组样本有重叠时不相加。</strong>}
          {aligned.asinReview&&<span className="block">订单与同店 FBA 快照按 SKU 核对 ASIN · 全部相符 {aligned.asinReview.matched} 单，存在冲突 {aligned.asinReview.different} 单，资料不足 {aligned.asinReview.unknown} 单。当前快照不能证明下单时的库存。</span>}
          {aligned.snapshotTiming&&<span className="block">
            样本 SKU 去重后按 FBA 平台最后更新时间统计 · 报告期前 {aligned.snapshotTiming.before} 个，期内 {aligned.snapshotTiming.during} 个，期后 {aligned.snapshotTiming.after} 个，时间待核对 {aligned.snapshotTiming.missing} 个，无同店快照 {aligned.snapshotTiming.unavailable} 个。
          </span>}
          {aligned.availability&&<span className="block">
            样本去重 SKU · 近 24 小时同步且 ASIN 一致的 FBA 快照中，有可售库存 {aligned.availability.positive} 个，可售为零 {aligned.availability.zero} 个。另有 {aligned.availability.unverified} 个待核验。快照仅供当前投放复核，不能推算历史库存。
            {aligned.stockIssues&&aligned.availability.unverified>0&&<span className="block">
              店铺快照缺失或商品身份待核对 {aligned.stockIssues.identity} 个，超过 24 小时未同步 {aligned.stockIssues.expired} 个，同步时间或数量异常 {aligned.stockIssues.invalid} 个。
              {aligned.identityReasons&&aligned.stockIssues.identity>0&&<span className="block">
                按 SKU 去重 · 无同店快照 {aligned.identityReasons.missing} 个，订单与库存 ASIN 冲突 {aligned.identityReasons.conflict} 个，ASIN 资料不完整或格式异常 {aligned.identityReasons.incomplete} 个。
                {aligned.identityReasons.conflict>0&&'请逐项核对订单与 FBA 的 SKU 对应关系，冲突商品已从可售统计中排除。'}
              </span>}
              {aligned.stockIssues.expired>0&&'请先同步美国站 FBA 库存，再复核加投计划。'}
            </span>}
            {aligned.availability.zero>0&&<strong>加大投放前请核实零库存商品的补货情况。</strong>}
            {(aligned.availability.zero>0||aligned.availability.unverified>0)&&
              (aligned.canInspectSite===true?
                <a className="ml-2 underline" target="_blank" rel="noopener noreferrer" href="/ads/inventory">新窗口核对美国站库存与利润</a>:
                <span className="block">全站库存与利润需由超级管理员核对。
                  <a className="underline" target="_blank" rel="noopener noreferrer" href="/ads/inventory#stock-cover">新窗口手动测算库存覆盖</a>
                </span>)}
          </span>}
          {aligned.asinGaps&&<span className="block">
            资料不足按首要原因计数 · 订单 SKU 或 ASIN 不完整 {aligned.asinGaps.order} 单，无可核验的同店快照 {aligned.asinGaps.noStock} 单，快照 ASIN 异常 {aligned.asinGaps.invalidStock} 单。
            {(aligned.asinGaps.noStock>0||aligned.asinGaps.invalidStock>0)&&<span>请管理员核对美国站 FBA 同步时间和店铺归属。缺少快照不代表库存为零。</span>}
          </span>}
          样本内已完成的利润核算批次 · 单批 {aligned.batches.single} 单，未匹配 {aligned.batches.missing} 单，多批 {aligned.batches.multiple} 单。
          {aligned.batchGaps&&<span className="block text-amber-700">
            未匹配订单中，已完成但店铺或平台归属待核对 {aligned.batchGaps.scope} 单，仅有本店未完成核算 {aligned.batchGaps.incomplete} 单，未找到本店核算明细 {aligned.batchGaps.absent} 单。每单只计一次。
            {aligned.batchGaps.scope>0&&'先核对利润明细的店铺与平台，再决定是否补算。'}
            {aligned.batchGaps.incomplete>0&&'请检查草稿、处理中及失败的核算批次。'}
            {aligned.batchGaps.absent>0&&'请核对订单是否在核算范围内。'}
          </span>}
          {aligned.batches.single>0&&Number.isInteger(aligned.batches.quantityMatched)&&<span className="block">
            单批订单中，全部 SKU 数量相符 {aligned.batches.quantityMatched} 单，待核对 {aligned.batches.single-aligned.batches.quantityMatched} 单。数量相符仍需核对成本和费用。
          </span>}
          {aligned.quantityIssues&&<span className="block">
            待核对订单按以下顺序每单只计一次 · 明细归属待核对 {aligned.quantityIssues.scope} 单，商品或数量信息不完整 {aligned.quantityIssues.unknown} 单，利润中存在订单外 SKU {aligned.quantityIssues.unexpected} 单，缺 SKU 利润行 {aligned.quantityIssues.missing} 单，拆行合计数量不符 {aligned.quantityIssues.different} 单。
          </span>}
          {aligned.allocation&&aligned.batches.quantityMatched>0&&<span className="block">
            数量相符订单的广告费分摊 · 正数 {aligned.allocation.positive} 单，零元 {aligned.allocation.zero} 单，缺失 {aligned.allocation.missing} 单，商品、币种或金额待核对 {aligned.allocation.review} 单。
            {aligned.allocationIssues&&<span className="block text-amber-700">
              优先排查原因 · 商品主档 SKU 不符 {aligned.allocationIssues.productMismatch} 单，未关联或商品停用 {aligned.allocationIssues.productUnknown} 单，币种非美元或缺失 {aligned.allocationIssues.currency} 单，金额格式异常 {aligned.allocationIssues.invalid} 单，负数待确认冲销 {aligned.allocationIssues.negative} 单。每单只列一项。
            </span>}
            {aligned.allocatedUsd!==undefined&&<span className="block font-medium">
              商品主档 SKU 匹配的美元分摊小计 ${aligned.allocatedUsd}，计入 {aligned.allocation.positive+aligned.allocation.zero} 单，样本内另有 {reviewed-aligned.allocation.positive-aligned.allocation.zero} 单未计入。
              订单按下单日统计，搜索词花费按投放日期统计，两者不能直接相减计算利润。
            </span>}
            {aligned.stockAllocation&&<span className="block">
              上述分摊中，全部 SKU 与本店 24 小时内同步的 FBA 快照及 ASIN 相符的有 {aligned.stockAllocation.orders} 单，
              {aligned.stockAllocation.usd===null?'暂无可核对金额':'分摊小计 $'+aligned.stockAllocation.usd}。该子集不重复相加，当前快照不代表下单时库存。
            </span>}
            {aligned.stockAllocation?.zeroStockOrders!==undefined&&<span className="block">
              其中全部 SKU 可售 {aligned.stockAllocation.orders-aligned.stockAllocation.zeroStockOrders} 单，至少一个 SKU 可售为零 {aligned.stockAllocation.zeroStockOrders} 单。
              {aligned.stockAllocation.zeroStockUsd!=null&&<span className="text-amber-700">
                后者整单广告费分摊合计 ${aligned.stockAllocation.zeroStockUsd}，不能归为缺货商品花费。加投前请核对最新可售量。
              </span>}
            </span>}
            零元不代表没有广告花费，分摊记录不能证明广告归因。
          </span>}
          {aligned.batches.multiple>0&&<strong className="text-amber-700">多批订单请先核对核算版本，勿直接累加。</strong>}
        </span>}
        美西下单日口径，含自然订单，未核验利润明细是否齐全。
      </div>
}

export function Results({accountId,reportId,accountVersion,windowKey,period,invalidateReport}:{windowKey?:string;invalidateReport?:(code:number)=>void;accountId:string;reportId:string;accountVersion?:string;period?:{startDate:string;endDate:string}}){
  const cache=useQueryClient()
  const [blocked,setBlocked]=useState(false)
  const query=useQuery<Parameters<typeof compareTermVersions>[0]&{orderWindow?:OrderPeriod}>({
    queryKey:['ads-terms',accountId,reportId,accountVersion,windowKey,period?.startDate,period?.endDate,'coverage'],retry:false,gcTime:0,staleTime:0,
    queryFn:async({signal})=>{
      const res=await fetch('/api/v1/ads/terms?'+new URLSearchParams({accountId,reportId,coverage:'1',...(accountVersion&&{accountVersion})}),{signal,cache:'no-store'})
      if(!signal.aborted&&[401,403,404,409,422].includes(res.status))
        invalidateReport?.([404,422].includes(res.status)?409:res.status)
      if(res.status===409){
        if(!signal.aborted)void cache.invalidateQueries({queryKey:['ads-accounts']},{cancelRefetch:false})
        throw new AdsApiError('广告账户已变化，请刷新账户并重新选择报告',409)
      }
      if(res.status===422)throw Error('报告归属或明细未通过核验，请检查广告账户绑定和归档凭证')
      if(!res.ok)throw Error('报告不可用，请检查权限')
      const data=await res.json()
      const archive=data?.archive
      if(period&&(data?.source!=='API'||archive?.id!==reportId||archive?.accountId!==accountId||
        (accountVersion!==undefined&&archive.accountVersion!==accountVersion)||
        typeof archive.startDate!=='string'||archive.startDate.slice(0,10)!==period.startDate||
        typeof archive.endDate!=='string'||archive.endDate.slice(0,10)!==period.endDate)){
        if(!signal.aborted)invalidateReport?.(409)
        throw Error('归档版本与所选期间不符，请刷新核对')
      }
      return data
    }
  })
  if(query.isError&&query.error instanceof AdsApiError&&query.error.status===409)
    return <button type="button" onClick={()=>window.location.reload()}>广告账户已变化，重新加载账户并选择报告</button>
  if(query.isError)return <button onClick={()=>query.refetch()}>{query.error.message}，点击重试</button>
  if(blocked)return <button disabled={query.isFetching} onClick={async()=>{
    const fresh=await query.refetch()
    if(fresh.isSuccess)setBlocked(false)
  }}>账户授权或版本已变化，重新核对当前报告</button>
  if(!query.data)return <p>正在汇总搜索词…</p>
  const {archive,orderWindow}=query.data
  const aligned=archive&&orderWindow&&archive.startDate.slice(0,10)===orderWindow.startDate&&
    archive.endDate.slice(0,10)===orderWindow.endDate?orderWindow:null
  return <>
    <p className="text-sm text-muted-foreground">{query.data.source==='API'
      ?'平台归档 · 已核对当前广告账户、报告期间与明细'
      :'手动导入 · 请核对原文件所属广告账户和报告期间'}</p>
    {archive&&(query.isFetching?<p role="status">正在核对同期订单…</p>:
      aligned?<OrderCoverage aligned={aligned}/>:
      <p role="status" className="rounded-md border p-3 text-sm text-amber-700">
        {orderWindow?'订单与归档期间不一致，已隐藏跨期数据。':'同期订单数据不可用，不能按零订单计算。请核对店铺绑定及订单查看权限。'}
        <button className="ml-2 underline" type="button" onClick={()=>query.refetch()}>重新核对同期订单</button>
      </p>)}
    {query.data.archive&&<VersionComparison key={query.data.archive.accountVersion} data={query.data} onBlocked={code=>{setBlocked(true);invalidateReport?.(code)}}/>}
    <div hidden={query.isFetching}><TermTable data={query.data}/></div>
  </>
}

function VersionComparison({data,onBlocked}:{onBlocked:(code:number)=>void;data:Parameters<typeof compareTermVersions>[0]}){
  const a=data.archive!
  const [id,choose]=useState('')
  const [page,setPage]=useState(1)
  const versions=useAdsReports({page,accountId:a.accountId,source:'API',reportType:'SEARCH_TERM',limit:100,
    startDate:a.startDate.slice(0,10),endDate:a.endDate.slice(0,10)},{accountVersion:a.accountVersion})
  const pages=versions.data?.pagination.totalPages??0
  const options=(versions.data?.items??[]).filter(r=>r.source==='API'&&r.id!==a.id&&r.binding!=='mismatch'&&
    r.startDate===a.startDate&&r.endDate===a.endDate&&r.accountId===a.accountId)
  const selected=options.find(r=>r.id===id)
  const baseline=useQuery<typeof data>({
    queryKey:['ads-terms',a.accountId,id,a.accountVersion],enabled:!!selected,retry:false,gcTime:0,staleTime:0,
    queryFn:async({signal})=>{
      const response=await fetch('/api/v1/ads/terms?'+new URLSearchParams({accountId:a.accountId,reportId:id,accountVersion:a.accountVersion}),{signal,cache:'no-store'})
      if(!response.ok)throw new AdsApiError('版本读取失败',response.status)
      const other=await response.json()
      if(other?.archive?.accountId!==a.accountId||other.archive.accountVersion!==a.accountVersion)
        throw new AdsApiError('账户版本变化',409)
      return other
    }
  })
  useEffect(()=>{
    const failure=versions.isError?versions.error:selected&&baseline.isError?baseline.error:null
    if(failure instanceof AdsApiError&&[401,403,409].includes(failure.status))onBlocked(failure.status)
  },[versions.isError,versions.error,selected,baseline.isError,baseline.error,onBlocked])
  if(versions.isError)return <button onClick={()=>versions.refetch()}>同期间版本读取失败，点击重试</button>
  if(!options.length&&page===1&&pages<=1)return null
  const result=selected&&baseline.isSuccess&&!baseline.isFetching&&baseline.data.archive?.id===id?
    compareTermVersions(data,baseline.data):null
  return <div className="space-y-2 rounded-md border p-3 text-sm">
    <ReportPager label="同期间版本" page={page} pages={pages} change={n=>{choose('');setPage(n)}}/>
    <label>同期间版本对比
      <select className={field+' ml-2'} value={selected?.id??''} onChange={e=>choose(e.target.value)}>
        <option value="">选择基准版本</option>
        {options.map(r=><option key={r.id} value={r.id}>{new Date(r.createdAt).toLocaleString()} · {r.id.slice(0,15)}</option>)}
      </select>
    </label>
    <p>当前版本 {a.id.slice(0,15)}。比较整份报告，不受下方筛选影响。同期间数据请勿累加。</p>
    {selected&&(baseline.isFetching?<p>正在核验基准版本…</p>:!result?<p>两个版本未通过同账户、同期间核验，请刷新重试。</p>:
      <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-right tabular-nums">
        <thead><tr><th>指标</th><th>基准</th><th>当前</th><th>当前减基准</th></tr></thead>
        <tbody>{([['spend','花费'],['zeroSpend','无销售词花费'],['sales','7 天销售额'],['clicks','点击'],['orders','7 天订单'],['acos','ACoS']] as const).map(([key,label])=>{
          const from=result.baseline[key],to=result.current[key]
          const format=(v:number|null,diff=false)=>v===null?'—':key==='acos'?v.toFixed(2)+(diff?' 个百分点':'%'):
            key==='clicks'||key==='orders'?v:fmtMoney(v)
          return <tr key={key}><th>{label}</th><td>{format(from)}</td><td>{format(to)}</td>
            <td>{format(key==='spend'||key==='sales'||key==='zeroSpend'?result.delta[key]:from===null||to===null?null:to-from,true)}</td></tr>
        })}</tbody>
      </table>
      <p className="mt-2">仅当前版本 {result.added} 词 · 仅基准版本 {result.removed} 词 · 同名词指标变化 {result.changed} 个</p>
      {(result.added>0||result.removed>0)&&<div className="mt-1 text-muted-foreground">
        {result.added>0&&<p>仅当前版本出现的词 · 花费 {fmtMoney(result.onlyCurrent.spend)} · 7 天销售额 {fmtMoney(result.onlyCurrent.sales)}</p>}
        {result.removed>0&&<p>仅基准版本出现的词 · 花费 {fmtMoney(result.onlyBaseline.spend)} · 7 天销售额 {fmtMoney(result.onlyBaseline.sales)}</p>}
        <p>未出现的词不按零销售计算。无销售词花费按各版本内同名词合并后统计。</p>
      </div>}
      {!!result.largest.length&&<details><summary className="cursor-pointer">同名词金额变化（按花费差额绝对值，最多 5 个）</summary>
        {result.largest.map(d=><p className="break-words" key={d.term}>{d.term} · 花费差额 {fmtMoney(d.spend)} · 销售差额 {fmtMoney(d.sales)}</p>)}
      </details>}
      </div>)}
  </div>
}

// 平台生成与手动导入共用一套筛选逻辑，来源和核对状态独立展示。
export function TermTable({data,configurationComplete,initialTerm='',online=false,source='',group,period,onDraftChange}:{configurationComplete?:boolean;initialTerm?:string;period?:{from:string;to:string;ordinal?:number};onDraftChange?:(dirty:boolean)=>void;group?:string;source?:string;data:ReturnType<typeof termInsights> & {issues:string[]};online?:boolean}){
  const [goal,setGoal]=useState('')
  const [minimum,setMinimum]=useState('10')
  const [confirmed,setConfirmed]=useState(false)
  const [filter,setFilter]=useState('全部')
  const [search,setSearch]=useState(initialTerm)
  const [exact,setExact]=useState(!!initialTerm)
  const [state,setState]=useState('')
  const [performance,setPerformance]=useState<PerformanceFilter>({})
  const [sort,setSort]=useState<ReceiptSort>(receiptSorts[0])
  const compare=(a:TermItem,b:TermItem)=>receiptRank(a,sort)-receiptRank(b,sort)||b.spend-a.spend
  const {items,excluded}=data
  const issues=data.issues??['摘要尚未核验']
  const ready=!issues.length&&confirmed&&!excluded&&Number.isFinite(Number(goal))&&Number(goal)>0&&Number.isSafeInteger(Number(minimum))&&Number(minimum)>0
  const query=search.trim().toLowerCase()
  const rows=(items as TermItem[]).filter(r=>exact?r.term.toLowerCase()===query:r.term.toLowerCase().includes(query))
    .filter(r=>matchesPerformance(r,performance))
    .filter(r=>!state||(state==='待核实'?!r.keywordState:r.keywordState?.split('、').includes(state)))
    .map(r=>({...r,status:signal(r,Number(goal),Number(minimum),ready)}))
    .sort(compare)
  const canReview=online&&!!group&&configurationComplete===true
  const candidates=canReview&&ready?rows.filter(exactReviewCandidate):[]
  const visible=ready&&filter==='转精准复核'?candidates:rows.filter(r=>!ready||filter==='全部'||r.status===filter)
  const [drafts,setDrafts]=useState(new Map<string,ReviewDraft>())
  const [decision,setDecision]=useState<ReviewDraft['decision']>('继续观察')
  const [receipt,setReceipt]=useState('')
  const [message,setMessage]=useState('')
  const [selected,setSelected]=useState(new Set<string>())
  const picked=visible.filter(r=>selected.has(r.term))
  const gap=online&&ready?targetGap(picked,Number(goal)):null
  function select(terms:string[],checked:boolean){
    const next=new Set(selected)
    for(const term of terms)checked?next.add(term):next.delete(term)
    setSelected(next)
  }
  function record(undo=false){
    try{
      const next=undo?new Map(drafts):recordDecisions(drafts,picked.map(r=>r.term),decision,receipt,goal,minimum)
      if(undo)for(const r of picked)next.delete(r.term)
      setDrafts(next)
      onDraftChange?.(!!next.size||(undo&&!!receipt.trim()))
      if(!undo)setReceipt('')
      setMessage('当前广告组已登记 '+next.size+' 个词，请导出保存')
    }catch(error){setMessage((error as Error).message)}
  }
  function download(allDrafts=false){
    const exported=allDrafts?(items as TermItem[]).filter(r=>drafts.has(r.term)).sort(compare)
      .map(r=>({...r,status:signal(r,Number(goal),Number(minimum),ready)})):picked
    if(!ready||!exported.length||!source)return
    if(receipt.trim()&&!window.confirm('输入框内的回执尚未登记，本次导出不会包含它。仍要导出？'))return
    const csv=reviewCsv(exported,source,goal,minimum,group,drafts,{
      sort,performance,search,state,filter,allDrafts,exact,
      summary:selectedTermSummary(exported),scenario:targetGap(exported,Number(goal))
    })
    const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}))
    const a=document.createElement('a')
    a.href=url
    const dates=period&&[period.from,period.to].every(d=>/^\d{4}-\d{2}-\d{2}$/.test(d))?[period.from,period.to]:[]
    const origin=group?(Number.isSafeInteger(period?.ordinal)?'广告组'+period?.ordinal:'单组'):'全部来源'
    a.download=['美国站搜索词',...dates,origin,allDrafts?'全部登记':'当前勾选'].join('-')+'.csv'
    a.click()
    setTimeout(()=>URL.revokeObjectURL(url),30000)
  }
  const {spend,sales,acos}=termAmounts(visible)
  return <>
    {group&&<p className="text-sm">本组 {items.length} 个搜索词中，{(items as TermItem[]).filter(r=>r.keywordState).length} 个匹配到配置线索，其中 {(items as TermItem[]).filter(r=>r.keywordState?.includes('否定')).length} 个涉及否定词。</p>}
    <p className="text-sm text-muted-foreground">{group?'含所属活动及本组同文本配置。否定词组按连续完整单词提示疑似覆盖，实际拦截以平台为准。':'单份报告按账户合并同名词。'}请核对广告组、匹配方式和归因期后再操作。筛选条件仅用于本次分析。</p>
    {issues.length>0?<p role="alert">明细与报告摘要未通过核对（{issues.join('、')}），仅供查看，暂停候选分类。</p>
      :<p className="text-sm text-muted-foreground">{online?'已核验日期、报表类型、行数、点击量、花费和销售额。尚未与平台总账对账。':'整份报告的行数、点击、花费和销售额已与导入摘要核对。'}</p>}
    {excluded>0&&<p role="alert">有 {excluded} 行字段不完整或格式异常。下方只统计有效行，暂停候选分类。</p>}
    <div className="flex flex-wrap items-end gap-3 text-sm">
      <label>目标 ACoS (%)<input className={field+' block w-36'} type="number" min="0" step="any" placeholder="输入运营目标" value={goal} disabled={!!drafts.size} onChange={e=>setGoal(e.target.value)}/></label>
      <label>最低点击量<input className={field+' block w-28'} type="number" min="1" value={minimum} disabled={!!drafts.size} onChange={e=>setMinimum(e.target.value)}/></label>
      <input aria-label="搜索词筛选" placeholder="查找搜索词或 ASIN" className={field} autoFocus={!!initialTerm} value={search} onChange={e=>{setSearch(e.target.value);if(!e.target.value.trim())setExact(false)}}/>
      <label><input type="checkbox" checked={exact} disabled={!query} onChange={e=>setExact(e.target.checked)}/> 搜索词完全相同</label>
      {exact&&<button className="text-sm text-primary underline" onClick={()=>{
        setExact(false);setSearch('');setState('');setFilter('全部');setPerformance({})
      }}>已精确定位 · {group?'查看组内全部词':'查看全部词'}</button>}
      {group&&<select aria-label="同组关键词配置" className={field} value={state} onChange={e=>setState(e.target.value)}>
        <option value="">全部关键词配置</option>
        {['精准启用','精准暂停','词组启用','词组暂停','广泛启用','广泛暂停','否定精准启用','否定词组启用','活动否定精准启用','活动否定词组启用','组否定词组疑似覆盖','活动否定词组疑似覆盖','待核实'].map(s=><option key={s}>{s}</option>)}
      </select>}
      <select aria-label="排序" className={field} value={sort} onChange={e=>setSort(e.target.value as typeof sort)}>
        {receiptSorts.map(label=><option key={label}>{label}</option>)}
      </select>
    </div>
    <TermPerformanceFilter label="在线效果筛选" value={performance} onChange={setPerformance}/>
    <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>已核实整份报告的 7 天归因窗口结束，且数据已更新</label>
    {!ready?<p className="text-sm text-muted-foreground">仅观察。填写正数目标、正整数点击门槛并确认归因后，可筛选候选词。</p>
      :<div className="flex flex-wrap gap-2">{['全部','达标候选','超目标','花费无销售','观察'].map(t=>
        <button key={t} aria-pressed={filter===t} className={field+' aria-pressed:bg-primary aria-pressed:text-primary-foreground'} onClick={()=>setFilter(t)}>
          {t} · {t==='全部'?rows.length:rows.filter(r=>r.status===t).length}
        </button>)}
        {canReview&&<button type="button" aria-pressed={filter==='转精准复核'} className={field+' aria-pressed:bg-primary aria-pressed:text-primary-foreground'} onClick={()=>setFilter('转精准复核')}>转精准复核 · {candidates.length}</button>}
      </div>}
    {ready&&online&&group&&<p className="text-sm">{canReview?'转精准复核只列达标且本组有同文本启用广泛或词组匹配的词。排除已有精准、同文本否定、疑似否定词组覆盖及疑似 ASIN。请核对否定词组、库存和利润后人工决定。':'配置未完整读取，暂停转精准复核筛选。'}</p>}
    <div className="grid grid-cols-2 gap-2 md:grid-cols-4">{[['搜索词',visible.length],['筛选花费',visible.length?fmtMoney(spend):'—'],['7 天销售额',visible.length?fmtMoney(sales):'—'],['汇总 ACoS',acos===null?'—':fmtPct(acos)]].map(([k,v])=>
      <div className="rounded-lg bg-muted p-3" key={k}><div className="text-xs text-muted-foreground">{k}</div><strong className="text-xl tabular-nums">{v}</strong></div>)}</div>
    {!!visible.length&&<p className="text-sm tabular-nums">筛选合计 · {conversionLabel(visible)}</p>}
    {online&&ready&&<div className="flex flex-wrap items-center gap-3 text-sm">
      <label><input type="checkbox" checked={!!visible.length&&picked.length===visible.length}
        onChange={e=>select(visible.map(r=>r.term),e.target.checked)}/> 全选筛选结果（{visible.length}）</label>
      <button disabled={!picked.length} className="rounded-md bg-primary px-3 py-2 text-primary-foreground disabled:opacity-50" onClick={()=>download()}>导出当前勾选（{picked.length}）</button>
      <button className="underline" onClick={()=>setSelected(new Set())}>清空全部</button>
      {!!picked.length&&<p aria-live="polite" className="tabular-nums">{selectedTermSummary(picked)}</p>}
      {gap&&<p className="w-full tabular-nums">
        已选目标测算 · {gap} 仅供复核，不预测调价效果。
      </p>}
      <span>隐藏的 {selected.size-picked.length} 项不导出。清单仅供复核，不可直接上传亚马逊。</span>
    </div>}
    {online&&ready&&group&&<section className="space-y-2 rounded-lg border p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="人工决定" className={field} value={decision} onChange={e=>setDecision(e.target.value as ReviewDraft['decision'])}>
          {decisions.map(d=><option key={d}>{d}</option>)}
        </select>
        <input className={field} aria-label="人工执行回执" maxLength={120} placeholder="手工执行回执（可选）" value={receipt} onChange={e=>{
          setReceipt(e.target.value)
          onDraftChange?.(drafts.size>0||!!e.target.value.trim())
        }}/>
        <button className={field} disabled={!picked.length} onClick={()=>record()}>登记勾选项（{picked.length}）</button>
        <button className={field} disabled={!drafts.size} onClick={()=>download(true)}>导出本组全部登记（{drafts.size}）</button>
        <button className="underline" disabled={!picked.some(r=>drafts.has(r.term))} onClick={()=>record(true)}>撤销勾选项登记</button>
      </div>
      {receipt.trim()&&<p role="status">回执尚未登记。请勾选对应搜索词，再点“登记勾选项”后导出。</p>}
      <p role="status">{message}</p>
      <p className="text-muted-foreground">仅本页草稿，不提交投放。本组全部登记包含筛选隐藏项。切组、刷新或重读报告前请先导出。撤销所有登记后可修改目标。</p>
    </section>}
    {!visible.length?<p>没有匹配的搜索词。</p>:<div className="max-h-96 overflow-auto"><table className="w-full whitespace-nowrap text-right text-sm tabular-nums">
      <thead className="sticky top-0 bg-muted"><tr>{['搜索词','分类',...(group?['同组关键词配置']:[]),'曝光','点击','点击率','7 天订单','转化率','CPC','花费','销售额','ACoS','ROAS','来源行数'].map(h=><th key={h} className="p-2 first:text-left">{h}</th>)}</tr></thead>
      <tbody>{visible.map(r=><tr className="border-b [&>td]:p-2" key={r.term}>
        <td className="min-w-48 max-w-72 whitespace-normal break-words text-left">
          {online&&ready&&<input className="mr-2" type="checkbox" aria-label={'选择 '+r.term} checked={selected.has(r.term)} onChange={e=>select([r.term],e.target.checked)}/>}
          {r.term}
          {drafts.has(r.term)&&<div className="text-xs font-medium text-primary">{drafts.get(r.term)?.decision} · {drafts.get(r.term)?.receipt||'未填回执'}</div>}
          {ready&&<div className="mt-1 text-xs text-muted-foreground">{reviewHint(r.status,r.keywordState)}</div>}
        </td>
        <td>{r.status}</td>{group&&<td>{r.keywordState??"待核实"}</td>}<td>{r.impressions??'—'}</td><td>{r.clicks}</td>
        <td>{r.impressions?fmtPct(r.clicks/r.impressions*100):'—'}</td><td>{r.orders??'—'}</td>
        <td>{r.clicks&&r.orders!=null?fmtPct(r.orders/r.clicks*100):'—'}</td><td>{fmtMoney(r.cpc)}</td><td>{fmtMoney(r.spend)}</td>
        <td>{fmtMoney(r.sales)}</td><td>{fmtPct(r.acos)}</td><td>{r.roas?.toFixed(2)??'—'}</td><td>{r.rows}</td>
      </tr>)}</tbody></table></div>}
  </>
}

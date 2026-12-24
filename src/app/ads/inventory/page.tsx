'use client'

import {SkuReview} from '@/components/ads/SkuReview'
import {useLayoutEffect,useRef,useState} from 'react'
import {useQuery} from '@tanstack/react-query'
import type {financeCoverage} from '@/lib/ads/finance-coverage'
import type {profitCoverage} from '@/lib/ads/profit-coverage'
import type {listingScope,orderProductReview} from '@/lib/ads/listing-scope'
import type {inventoryReview} from '@/lib/ads/inventory-review'
import {inventoryReviewFlags} from '@/lib/ads/inventory-diff'
import {stockCover} from '@/lib/ads/stock-cover'

const states={overdue:'进度待核对',none:'暂无记录',processing:'处理中',success:'成功',partial:'部分完成',failed:'失败',not_supported:'不支持',unknown:'状态待核对'}
type SiteSync={resource:'orders'|'fbaInventory';status:keyof typeof states;startedAt:string|null;lastSuccess:string|null;reason:string|null}
const localTime=(date:string)=>new Date(date).toLocaleString('zh-CN',{hour12:false})
type Stock={sku:string;asin:string|null;availableQty:number;reservedQty:number;inboundQty:number;syncedAt:string}
const input='block w-full rounded-md border bg-background px-3 py-2 text-sm'

// 不向普通广告账户透传缺失店铺归属的站点库存。
export default function AdsInventoryPage(){
  const [search,setSearch]=useState('')
  const [selected,setSelected]=useState<Stock|null>()
  const query=useQuery<{rows:Stock[];more:boolean;gaps?:{orders:number;stock:number};sync?:SiteSync[]}>({
    queryKey:['ads-us-inventory'],retry:false,gcTime:0,refetchInterval:60000,
    queryFn:async({signal})=>{
      const res=await fetch('/api/v1/ads/inventory',{cache:'no-store',signal})
      if(!res.ok)throw Error(res.status===403?'站点快照仅供全局超级管理员核对。可在下方手动测算。':'无法读取库存，请检查登录或连接。')
      return res.json()
    }
  })
  const rows=query.isError?[]:query.data?.rows??[]
  const list=rows.filter(r=>[r.sku,r.asin].some(s=>s?.toLowerCase().includes(search.trim().toLowerCase())))
  const freshSnapshot=(r:Stock)=>{
    const age=Date.now()-Date.parse(r.syncedAt)
    return age>=0&&age<=86400000
  }
  const stale=rows.filter(r=>!freshSnapshot(r)).length
  // 精确绑定操作员选中的快照，刷新后同 SKU 的新数量也须重新选择。
  const active=!selected?undefined:list.find(r=>r.sku===selected.sku&&r.asin===selected.asin&&
    r.syncedAt===selected.syncedAt&&r.availableQty===selected.availableQty&&
    r.reservedQty===selected.reservedQty&&r.inboundQty===selected.inboundQty&&freshSnapshot(r))
  useLayoutEffect(()=>{
    if(selected&&!active)setSelected(null)
    if(!active)return
    const expires=Date.parse(active.syncedAt)+86400001
    const timer=setTimeout(()=>setSelected(null),Math.max(0,expires-Date.now()))
    return ()=>clearTimeout(timer)
  },[selected,active])
  return <div className="space-y-5">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div><h1 className="text-2xl font-semibold">美国站 · FBA 库存核对</h1>
        <p className="text-sm text-muted-foreground">站点同步记录不区分店铺，历史快照可能缺少归属。请勿据此直接调整投放。</p></div>
      <button className="rounded-md border px-4 py-2 text-sm" disabled={query.isFetching} onClick={()=>query.refetch()}>重读快照</button>
    </header>
    {!query.isError&&query.data?.sync&&<section aria-label="美国站同步状态" className="grid gap-3 md:grid-cols-2">
      {query.data.sync.map(item=><div key={item.resource} className="space-y-1 rounded-xl border bg-card p-4 text-sm">
        <div className="flex justify-between gap-3">
          <strong>{item.resource==='orders'?'零售订单':'FBA 库存'}</strong>
          <span className={item.reason?'text-amber-700':'text-muted-foreground'}>{states[item.status]}</span>
        </div>
        {item.startedAt&&<p>最近启动 · {localTime(item.startedAt)}</p>}
        <p>最近成功 · {item.lastSuccess?localTime(item.lastSuccess):'暂无成功记录'}</p>
        {item.reason&&<p className="text-amber-700">{item.reason}</p>}
      </div>)}
    </section>}
    {!query.isError&&query.data?.gaps&&(query.data.gaps.orders>0||query.data.gaps.stock>0)&&
      <section aria-label="美国站归属待核验" className="rounded-xl border border-amber-400 p-4 text-sm">
        <strong>美国站全部本地记录 · 缺少卖家标记的订单 {query.data.gaps.orders} 单，店铺标记不完整的 FBA 快照 {query.data.gaps.stock} 条</strong>
        <p>这些记录未计入已核验的店铺数据。请先核对卖家和商品归属，勿将缺失数据当作零销量或零库存。</p>
      </section>}
    {query.isError?<p role="alert">{query.error.message}</p>:query.isLoading?<p>正在读取库存…</p>:
      <section className="space-y-3 rounded-xl border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="font-semibold">{list.length} 个 SKU · 按可售量升序</h2>
          <input className={input+' max-w-xs'} aria-label="搜索库存" placeholder="输入 SKU 或 ASIN" value={search} onChange={e=>{setSearch(e.target.value);setSelected(undefined)}}/>
        </div>
        {stale>0&&<p role="alert" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
          已载入的 {rows.length} 条库存中有 {stale} 条同步时间过期或异常，仅供历史核对。重读快照不会从亚马逊更新库存。
        </p>}
        {query.data?.more&&<p>仅载入可售量最低的 500 条，搜索限已载入记录。</p>}
        <div className="max-h-80 overflow-auto"><table className="w-full whitespace-nowrap text-right text-sm tabular-nums">
          <thead className="sticky top-0 bg-muted"><tr>{['卖家 SKU','ASIN','可售','预留','在途','ERP 同步时间','操作'].map(h=><th key={h} className="p-2 first:text-left">{h}</th>)}</tr></thead>
          <tbody>{list.map(r=>{
            const fresh=freshSnapshot(r)
            return <tr key={r.sku} className="border-b [&>td]:p-2"><td className="text-left">{r.sku}</td><td>{r.asin||'—'}</td>
              <td>{r.availableQty}{!fresh&&'（历史）'}</td><td>{r.reservedQty}</td><td>{r.inboundQty}</td><td>{new Date(r.syncedAt).toLocaleString()}</td>
              <td>{fresh?<button className="underline" onClick={()=>setSelected(r)}>{active===r?'已选':'测算覆盖'}</button>:'待更新'}</td></tr>
          })}</tbody></table></div>
        {!list.length&&<p>没有匹配的库存记录。</p>}
        <p className="text-xs text-muted-foreground">超过 24 小时的快照暂不带入测算。预留不重复扣减，在途不计入可售。</p>
      </section>}
    {query.isSuccess&&!query.isError&&<><FinanceCheck/><Compare/></>}
    {selected===null&&<p role="alert" className="text-amber-700">所选库存快照已变化或不可用，请重新选择 SKU。当前为手动测算。</p>}
    <Calculator key={JSON.stringify(active)??'manual'} item={active}/>
    {active&&<button className="text-sm underline" onClick={()=>setSelected(undefined)}>切回手动输入</button>}
  </div>
}

function Calculator({item}:{item?:Stock}){
  const [values,setValues]=useState([item?String(item.availableQty):'','','','0'])
  const [increment,setIncrement]=useState('0')
  const result=increment.trim()&&values.every(v=>v.trim())?stockCover(+values[0],+values[1],+values[2],+values[3],+increment):null
  return <section id="stock-cover" className="scroll-mt-24 space-y-4 rounded-xl border bg-card p-4">
    <h2 className="break-all font-semibold">库存覆盖测算 · {item?.sku??'手动输入'}</h2>
    {item&&<p className="break-all text-sm text-amber-700">美国站快照 · ASIN {item.asin||'待核对'} · {localTime(item.syncedAt)}。请先核实店铺归属，预留和在途均未计入可售件数。</p>}
    <div className="grid grid-cols-2 gap-3 md:grid-cols-4">{['可售件数','日均销量（件）','补货提前期（天）','安全天数'].map((label,i)=>
      <label key={label} className="text-sm">{label}<input type="number" min={i===2?1:0} step={i===1?'any':1} className={input}
        readOnly={!!item&&i===0} value={values[i]} onChange={e=>setValues(values.map((v,j)=>i===j?e.target.value:v))}/></label>)}</div>
    <label className="block text-sm">投放预计新增销量（提前期与安全期合计件数）
      <input type="number" min="0" step="1" className={input} value={increment} onChange={e=>setIncrement(e.target.value)}/>
    </label>
    <p role="status" className="rounded-lg bg-muted p-3">{result?
      `基准可覆盖 ${result.days.toFixed(1)} 天 · ${result.risk?'预计补货前断货':result.gap?'安全库存不足':'覆盖提前期'} · 含安全期缺口 ${result.gap} 件`
      :'请填写非负整数库存、新增销量和安全天数，日均销量须大于零，提前期至少 1 天。'}</p>
    {result&&<div aria-live="polite" className="space-y-1 text-sm">
      <p>基准需求 {result.demand} 件 · 可承接新增销量 {result.headroom} 件</p>
      <p className={result.projectedGap?'text-amber-700':''}>计入投放增量后缺口 {result.projectedGap} 件
        {result.projectedGap>0?'，加投前请核对补货计划。':'，现有可售量可覆盖预计需求。'}</p>
      <p>只填超出基准日销的新增件数，避免重复计算原有广告销量。</p>
    </div>}
    <p className="text-sm text-muted-foreground">按日均销量恒定测算。缺口尚未扣除已安排的到货。请先核对到货日和实际需求，不会创建采购单或变更广告。</p>
  </section>
}

function Compare(){
  const skuResults=useRef<HTMLDivElement>(null)
  const [filter,setFilter]=useState('全部')
  const [term,setTerm]=useState('')
  const q=useQuery<ReturnType<typeof inventoryReview>&{at:string;coverage:Awaited<ReturnType<typeof profitCoverage>>['coverage'];listingCheck:ReturnType<typeof listingScope>|null;orderCheck:ReturnType<typeof orderProductReview>|null}>({
    queryKey:['us-inventory-diff'],enabled:false,retry:false,gcTime:0,
    queryFn:async({signal})=>{
      const res=await fetch('/api/v1/ads/inventory',{method:'POST',signal,cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'compare'})})
      if(!res.ok)throw Error(res.status===409?'配置已变更或正在同步，请稍后重新核对。':res.status===403?'请确认库存核对权限。':'读取失败，请核对美国站授权后重试。')
      return res.json()
    }
  })
  const data=q.isSuccess&&!q.isFetching?q.data:null
  const listingAsins=new Map(data?.listingCheck?.items.map(r=>[r.sku,r.listingAsin]))
  const states=new Map(data?.listingCheck?.items.map(r=>[r.sku,r.state]))
  const costs=new Map(data?.coverage?.skuChecks?.map(r=>[r.sku,r]))
  const gaps=new Map(data?.coverage?.detailReview?.affected.map(r=>[r.sku,r.issues]))
  const flags=new Map(data?.items.map(r=>[r.sku,inventoryReviewFlags(r,states.get(r.sku),costs.get(r.sku),gaps.get(r.sku))]))
  const gapFilters=Array.from(new Set(Array.from(gaps.values()).flat())).sort()
  const accepts=(sku:string,status:string,k:string)=>k==='全部'||(k==='有待核对项'&&!!flags.get(sku)?.length)||
    (k==='多项待核对'&&(flags.get(sku)?.length??0)>1)||flags.get(sku)?.includes(k)||status===k||states.get(sku)===k||
    costs.get(sku)?.cost===k||costs.get(sku)?.ledgerStatus===k||gaps.get(sku)?.includes(k)
  const matches=data?.items.filter(r=>[r.sku,r.localAsin,r.liveAsin,listingAsins.get(r.sku)].some(v=>v?.toLowerCase().includes(term.trim().toLowerCase())))??[]
  const filters=['全部','有待核对项','多项待核对','FBA 可售为零','库存差异',
    ...(data?.listingCheck?['清单待核对']:[]),...(costs.size?['成本或台账待核对']:[]),'数量变化','仅平台','仅 ERP','标识待核对','一致','ASIN 冲突','清单未返回','标识缺失',
    ...(gaps.size?['利润明细待核对',...gapFilters]:[]),...(costs.size?['未匹配商品','缺参考成本','成本需换汇','无台账','台账映射冲突','缺台账成本']:[])]
  const activeFilter=filters.includes(filter)?filter:'全部'
  const rows=matches.filter(r=>accepts(r.sku,r.status,activeFilter))
  return <section className="space-y-3 rounded-xl border bg-card p-4 text-sm">
    <header className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-semibold">亚马逊与 ERP 库存差异</h2>
      <button className="rounded-md bg-primary px-3 py-2 text-primary-foreground" disabled={q.isFetching} onClick={()=>q.refetch()}>
        {q.isFetching?'正在读取 FBA…':'只读核对美国站库存'}
      </button>
    </header>
    <p>按 SKU 和商品标识比较，不证明卖家归属，不修改库存或投放。</p>
    {q.isError&&<p role="alert">{q.error.message}</p>}
    {data&&<>
      <p role="status">{new Date(data.at).toLocaleString()} · 平台 {data.liveCount} 条 · ERP {data.localCount} 条 · 可售数量不同 {data.changed} 条</p>
      {data.review&&<div className="space-y-1 rounded-lg border p-3">
        <strong>归属核验 · 历史未绑定 {data.review.legacy} 条，商品对照不完整 {data.review.unmatched} 条，归属冲突 {data.review.conflicts} 条</strong>
        {data.listingCheck&&<p>卖家清单与 FBA 对照 · ASIN 冲突 {data.listingCheck.counts.conflicts} 条，清单未返回 {data.listingCheck.counts.absent} 条。未返回不代表已下架。</p>}
        {data.review.issues.map(issue=><p key={issue}>{issue}</p>)}
        {data.review.digest&&<p>待人工核实的范围编号 {data.review.digest.slice(0,12)}。本次仅预检，未确认归属。</p>}
      </div>}
      {data.orderCheck&&<section className="space-y-1 rounded-lg bg-muted p-3">
        <h3 className="font-medium">订单与利润核对 · 最近 {data.orderCheck.orders} 笔已发货订单（最多 100 笔）</h3>
        <p>缺少明细 {data.orderCheck.missingItems} 笔 · 商品一致 {data.orderCheck.matched} 行 · 清单冲突 {data.orderCheck.listingConflicts} 行 · 订单 ASIN 不符 {data.orderCheck.mismatch} 行</p>
        <p>未找到库存 {data.orderCheck.noInventory} 行 · 清单未核实 {data.orderCheck.notListed} 行 · 商品信息不完整 {data.orderCheck.incomplete} 行</p>
        <p>已完成核算的利润明细 {data.orderCheck.profitRows} 行，其中 {data.orderCheck.profitNeedsReview} 行需复查。仅比较商品信息，不代表已核准店铺、成本或利润。</p>
      </section>}
      {data.coverage&&<section className="space-y-1 rounded-lg border p-3">
        <h3 className="font-medium">利润核算缺口 · 暂不可确认实际利润</h3>
        <p>FBA 共 {data.coverage.catalog.total} 个 SKU，未匹配启用商品 {data.coverage.catalog.noProduct} 个，缺有效成本 {data.coverage.catalog.noCost} 个，需换汇 {data.coverage.catalog.foreignCurrency} 个，有美元参考成本 {data.coverage.catalog.referenceUsd} 个。</p>
        <p>美国 FBA 台账中，{data.coverage.candidates.matched} 个 SKU 的商品标识一致，其中 {data.coverage.candidates.positiveCost} 个有正数单位成本。另有 {data.coverage.candidates.unresolved} 个需核实映射。</p>
        {!data.orderCheck?<p>卖家与站点归属未核实，暂不统计订单和利润。</p>:<p>该店最近 {data.coverage.orders.total} 笔已发货订单中，卖家未核实 {data.coverage.orders.unbound} 笔，平台费或佣金缺失 {data.coverage.orders.missingHeaderFees} 笔，无本账户已完成利润明细 {data.coverage.orders.noCompletedDetail} 笔。各项可能重叠。SKU 与 ASIN 均匹配时，可在下方筛选“订单无本账户已完成利润明细”。</p>}
        {data.orderCheck&&data.coverage.orders.total>0&&data.coverage.orders.period&&<p className="text-muted-foreground">
          {data.coverage.orders.period.start&&<>样本下单日（美西）{data.coverage.orders.period.start} 至 {data.coverage.orders.period.end}。</>}
          {data.coverage.orders.period.undated>0&&<>另有 {data.coverage.orders.period.undated} 单缺下单日期。</>}
          最近订单样本与当前库存仅用于查缺口，不能据此计算广告报告期间利润。
        </p>}
        {data.orderCheck&&data.coverage.detailReview&&<>
          <p>已完成核算的明细共 {data.coverage.detailReview.completed} 行，其中 {data.coverage.orders.unverifiedDetails} 行待核对。每行可能存在多项缺口。</p>
          {!!data.coverage.detailReview.overlap?.orders&&<p className="font-medium text-amber-700">
            {data.coverage.detailReview.overlap.orders} 笔订单中有 {data.coverage.detailReview.overlap.orderSkus} 个订单与 SKU 组合出现在多个已完成核算批次。请先确认采用哪个版本，避免重复计入利润。
          </p>}
          {data.coverage.detailReview.adAllocation&&<div className="rounded border p-2">
            <strong>广告费分摊复核</strong>
            {data.coverage.detailReview.adBatches&&<p>按订单和核算批次分组，广告费缺记录 {data.coverage.detailReview.adBatches.missing} 组，合计为零 {data.coverage.detailReview.adBatches.zero} 组，合计为正 {data.coverage.detailReview.adBatches.positive} 组，金额待核对 {data.coverage.detailReview.adBatches.review} 组，未参与 {data.coverage.detailReview.adBatches.excluded} 组。只核对归属和数量完整的美元批次，不跨批次累加。</p>}
            {data.coverage.detailReview.adBatches?.excluded>0&&data.coverage.detailReview.adExclusions&&
              <p className="text-amber-700">未参与原因（每组只计首项） · 卖家、账户或平台不符 {data.coverage.detailReview.adExclusions.scope} 组，币种非美元 {data.coverage.detailReview.adExclusions.currency} 组，数量待核对 {data.coverage.detailReview.adExclusions.quantity} 组，订单与库存标识未匹配 {data.coverage.detailReview.adExclusions.identity} 组，商品主档未匹配 {data.coverage.detailReview.adExclusions.product} 组。</p>}
            {data.coverage.detailReview.adBatches?.review>0&&data.coverage.detailReview.adReview&&
              <p className="text-amber-700">金额待核对 · 负数待查冲销 {data.coverage.detailReview.adReview.negative} 组，金额格式异常 {data.coverage.detailReview.adReview.invalid} 组。先核对账单和冲销记录，不用正负抵消推断零花费。</p>}
            <p>全部已完成明细中，缺记录 {data.coverage.detailReview.adAllocation.missing} 行，零值 {data.coverage.detailReview.adAllocation.zero} 行，正数 {data.coverage.detailReview.adAllocation.positive} 行，负数 {data.coverage.detailReview.adAllocation.negative} 行，格式异常 {data.coverage.detailReview.adAllocation.invalid??0} 行。</p>
            <p>同订单同 SKU 跨批次分摊金额一致 {data.coverage.detailReview.adAllocation.same} 组，不一致 {data.coverage.detailReview.adAllocation.changed} 组，无法比较 {data.coverage.detailReview.adAllocation.unknown} 组。</p>
            <p className="text-muted-foreground">明细未关联广告账单和分摊规则，零值不能证明没有投流。搜索词归因销售额不计作订单利润。</p>
          </div>}
          {data.coverage.detailReview.revenueChecks&&<div className="rounded border p-2">
            <strong>订单金额核对 · 按订单和核算批次计数</strong>
            {Object.entries(data.coverage.detailReview.revenueChecks).map(([key,c])=>
              <p key={key}>{key==='sales'?'订单小计与明细销售额':'订单总额与明细总收入'}相等 {c.equal} 组，不等 {c.different} 组，未参与 {c.excluded} 组。</p>)}
            <p>同批拆行相加，不跨批次累计。可按差异筛选该批次涉及的 SKU，不能据此认定某个 SKU 金额有误。请先核对税费、运费及折扣口径。归属、数量或美元金额无法核实时不参与比较。</p>
          </div>}
          {data.coverage.detailReview.feeChecks&&<div className="rounded border p-2">
            <strong>平台费分摊试算 · 按订单和核算批次计数</strong>
            <p>仅与订单平台费相等 {data.coverage.detailReview.feeChecks.platformOnly} 组，仅与平台费加佣金相等 {data.coverage.detailReview.feeChecks.withCommission} 组，两者均相等 {data.coverage.detailReview.feeChecks.both} 组，两者均不等 {data.coverage.detailReview.feeChecks.neither} 组，未参与 {data.coverage.detailReview.feeChecks.excluded} 组。</p>
            <p className="text-muted-foreground">明细是否含佣金尚待确认。只比较归属、商品、数量和费用完整的美元批次，不据此调整利润。</p>
          </div>}
          {data.coverage.detailReview.quantities&&<p>已核实账户按订单、核算批次及 SKU 分组，拆行合计后数量一致 {data.coverage.detailReview.quantities.matched} 组，数量不符 {data.coverage.detailReview.quantities.different} 组，缺利润行 {data.coverage.detailReview.quantities.missing} 组，无法核对 {data.coverage.detailReview.quantities.unknown} 组。数量一致不代表利润已确认。</p>}
          <ul className="flex flex-wrap gap-2">{data.coverage.detailReview.reasons.map(r=>
            <li className="rounded border px-2 py-1" key={r.reason}>
              <span>{r.reason} · {r.count} 行</span>
              {gapFilters.includes(r.reason)&&<button type="button" className="ml-2 underline" aria-label={'查看关联 SKU '+r.reason}
                onClick={()=>{setTerm('');setFilter(r.reason);skuResults.current?.focus()}}>
                {term?'清除搜索并查看关联 SKU':'查看关联 SKU'}
              </button>}
            </li>)}</ul>
          <p>下表仅关联卖家、账户、平台、订单 ASIN 和库存 SKU 均匹配的明细。其余缺口只计入汇总。</p>
        </>}
        <p className="text-muted-foreground">当前商品参考价不能替代历史批次成本。结算、退款及广告费分摊尚待核对，缺失费用不按零计。</p>
      </section>}
      <p>按 SKU 合并可售为零、库存差异、清单、成本台账与利润明细五类问题。多项待核对表示至少两类，未核验的数据不计入。</p>
      <input aria-label="搜索库存差异" placeholder="搜索差异 SKU 或 ASIN" className={input+' max-w-sm'} value={term} onChange={e=>setTerm(e.target.value)}/>
      <div ref={skuResults} tabIndex={-1} aria-label="库存差异筛选" className="flex scroll-mt-24 flex-wrap gap-2">{filters.map(k=>
        <button key={k} className="rounded-md border px-2 py-1 aria-pressed:bg-primary aria-pressed:text-primary-foreground" aria-pressed={activeFilter===k} onClick={()=>setFilter(k)}>
          {k} · {k==='全部'?matches.length:matches.filter(r=>accepts(r.sku,r.status,k)).length}
        </button>)}</div>
      <InventoryReviewExport key={JSON.stringify([data.at,activeFilter,term])} at={data.at} filter={activeFilter} query={term.trim()}
        orders={data.orderCheck?.orders} period={data.orderCheck?data.coverage?.orders?.period:undefined}
        rows={rows.map(r=>[r.sku,flags.get(r.sku)?.join('、')||'—',r.status,states.get(r.sku)??'未核验',
          costs.get(r.sku)?.cost??null,costs.get(r.sku)?.ledgerStatus??null,gaps.get(r.sku)?.join('、')??null,
          r.localAsin,r.liveAsin,listingAsins.get(r.sku)??null,...(r.local??[null,null,null]),...(r.live??[null,null,null]),r.delta])}/>
      <SkuReview rows={rows}/>
      <div className="max-h-96 overflow-auto"><table className="w-full whitespace-nowrap text-left">
        <thead className="sticky top-0 bg-muted"><tr>{['SKU','核对重点','状态','FBA 与商品清单','商品参考成本','美国 FBA 台账','利润明细缺口','ERP / FBA / 清单 ASIN','ERP 可售 / 预留 / 在途','平台可售 / 预留 / 在途','可售差额（平台减 ERP）'].map(h=><th className="p-2" key={h}>{h}</th>)}</tr></thead>
        <tbody>{rows.map(r=><tr key={r.sku} className="border-t [&>td]:p-2"><td>{r.sku}</td><td className="min-w-36 max-w-56 whitespace-normal">{flags.get(r.sku)?.join('、')||'—'}</td><td>{r.status}</td><td>{states.get(r.sku)??'未核验'}</td><td>{costs.get(r.sku)?.cost??'—'}</td><td>{costs.get(r.sku)?.ledgerStatus??'—'}</td><td className="max-w-64 whitespace-normal">{gaps.get(r.sku)?.join('、')??'—'}</td><td>{r.localAsin??'—'} / {r.liveAsin??'—'} / {listingAsins.get(r.sku)??'—'}</td>
          <td>{r.local?.join(' / ')??'—'}</td><td>{r.live?.join(' / ')??'—'}</td><td>{r.delta??'—'}</td></tr>)}</tbody>
      </table></div>
      {!rows.length&&<p>无匹配记录。</p>}
    </>}
  </section>
}

function InventoryReviewExport({rows,at,filter,query,orders,period}:{
  orders?:number;period?:{start:string|null;end:string|null;undated:number};rows:(string|number|null)[][];at:string;filter:string;query:string}){
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState(false)
  const current=useRef<symbol|null>(null)
  useLayoutEffect(()=>()=>{current.current=null},[])
  async function download(){
    if(!rows.length||current.current)return
    const token=Symbol()
    current.current=token
    setBusy(true)
    setError(false)
    try{
      const {Workbook}=await import('exceljs')
      if(current.current!==token)return
      const book=new Workbook()
      const sheet=book.addWorksheet('美国站库存核对',{views:[{state:'frozen',xSplit:1,ySplit:1}]})
      const headers=['亚马逊 SKU','核对重点','状态','FBA 与商品清单','商品参考成本','美国 FBA 台账','利润明细缺口',
        'ERP ASIN','FBA ASIN','清单 ASIN','ERP 可售','ERP 预留','ERP 在途','FBA 可售','FBA 预留','FBA 在途','可售差额（平台减 ERP）',
        '核对结果','负责人','跟进备注']
      sheet.columns=headers.map((header,i)=>({header,width:[1,6,19].includes(i)?42:i===0?30:20}))
      for(const values of rows)sheet.addRow(values)
      sheet.autoFilter='A1:T1'
      sheet.getRow(1).font={bold:true}
      const note=book.addWorksheet('核对范围')
      note.columns=[{width:22},{width:86}]
      note.addRows([['站点','Amazon US'],['读取时间',at],['筛选',filter],['搜索',query||'全部'],['导出 SKU 数',rows.length],
        ['订单样本',orders===undefined?'未完成订单关联核验':'最近 '+orders+' 笔已发货订单（最多 100 笔）'],
        ['样本日期（美西）',period?.start&&period.end?period.start+' 至 '+period.end:'无可用日期'],
        ['缺少日期的订单',period?.undated??'未核验'],
        ['利润口径','仅列与库存商品匹配的已知缺口。订单样本不代表广告归因期间或全部订单。'],
        ['使用说明','仅供人工核对。空白表示无对应数据，不能按零处理。此表不确认卖家归属或实际利润。']])
      const bytes=await book.xlsx.writeBuffer()
      if(current.current!==token)return
      const link=document.createElement('a')
      link.href=URL.createObjectURL(new Blob([bytes],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}))
      link.download='美国站库存核对-'+at.slice(0,10)+'.xlsx'
      link.click()
      setTimeout(()=>URL.revokeObjectURL(link.href),30000)
    }catch{if(current.current===token)setError(true)}
    finally{if(current.current===token){current.current=null;setBusy(false)}}
  }
  return <div>
    <button className="rounded-md border px-3 py-2 disabled:opacity-50" disabled={busy||!rows.length} onClick={download}>
      {busy?'正在生成核对清单…':'导出库存核对清单（'+rows.length+'）'}
    </button>
    {error&&<span role="alert">生成失败，请重试。</span>}
  </div>
}

function FinanceCheck(){
  const q=useQuery<Awaited<ReturnType<typeof financeCoverage>>&{start:string;end:string}>({
    queryKey:['us-finance-coverage'],enabled:false,gcTime:0,retry:false,
    queryFn:async({signal})=>{
      const res=await fetch('/api/v1/ads/inventory',{method:'POST',signal,cache:'no-store',
        headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'finance'})})
      if(!res.ok)throw Error(res.status===403?'请核对财务查看权限。':res.status===409?
        '配置已变化或正在同步，请稍后再试。':'核对未完成，请检查美国站财务接口授权及卖家归属。')
      return res.json()
    }
  })
  const data=q.isSuccess&&!q.isFetching?q.data:null
  const pacific=(v:string)=>new Date(v).toLocaleString('zh-CN',{timeZone:'America/Los_Angeles',hour12:false})
  return <section className="space-y-3 rounded-xl border bg-card p-4 text-sm">
    <header className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-semibold">美国站财务流水与订单对账</h2>
      <button disabled={q.isFetching} className="rounded-md border px-3 py-2" onClick={()=>q.refetch()}>
        {q.isFetching?'正在读取流水…':'只读核对财务流水'}
      </button>
    </header>
    <p className="text-muted-foreground">按入账时间回查七天，预留最近三天。按订单号去重，退款和结算记录不重复算作订单。仅核对归属，不确认利润。</p>
    {q.isError&&<p role="alert">{q.error.message}</p>}
    {data&&<>
      <p>美西时间 {pacific(data.start)} 至 {pacific(data.end)}</p>
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        {Object.entries({'关联订单':data.orders.total,'归属已核实':data.orders.matched,'ERP 缺单':data.orders.missing,'归属待核实':data.orders.unverified})
          .map(([name,n])=><div key={name} className="rounded-lg bg-muted p-3">{name}<strong className="block text-xl">{n}</strong></div>)}
      </div>
      <p>共 {data.transactions.total} 笔流水，分项未对平 {data.transactions.unbalanced} 笔，无订单号 {data.transactions.noOrder} 笔，非标准引用 {data.transactions.otherReference} 笔。</p>
      <div className="space-y-1 rounded-lg border p-3">
        <h3 className="font-medium">流水分类与费用覆盖</h3>
        <p>发货 {data.flow.shipments} 笔，退款 {data.flow.refunds} 笔，其他 {data.flow.other} 笔。</p>
        <p>暂缓释放 {data.flow.deferred} 笔，直接释放 {data.flow.released} 笔，暂缓后释放 {data.flow.afterDeferral} 笔，未知状态 {data.flow.unknown} 笔。</p>
        <p>含佣金 {data.fees.commission} 笔，含 FBA 费用 {data.fees.fba} 笔，含其他费用 {data.fees.other} 笔，子项未对平 {data.fees.nestedMismatch} 笔。</p>
        <p>已核实订单中，窗口内下单 {data.timing.within} 笔，此前下单 {data.timing.prior} 笔，缺少日期 {data.timing.unknown} 笔，入账早于下单 {data.timing.invalid} 笔。</p>
        <p>已核实订单中，佣金相符 {data.commission.matched} 笔，金额不同 {data.commission.different} 笔，ERP 缺佣金 {data.commission.missing} 笔，暂不可比 {data.commission.excluded} 笔。</p>
        <p className="text-muted-foreground">仅比较窗口内单笔已释放发货流水，要求 SKU、ASIN、件数及费用分项全部核对通过。退款、多笔及缺明细订单暂不可比。</p>
        <p className="text-muted-foreground">一笔流水可含多类费用。未识别到费用不代表费用为零。释放状态不代表银行已到账。</p>
      </div>
      {data.orders.missingItems>0&&<p>已核实订单中还有 {data.orders.missingItems} 笔缺少 SKU 明细。</p>}
      {data.orders.missing>0&&<p>请先检查订单同步进度。入账时间可能晚于下单时间，补录范围需覆盖原订单。</p>}
    </>}
  </section>
}

'use client'

import DayTasks,{type TaskPosition,type TaskRecovery} from './DayTasks'
import {useMemo,useRef,useState,useEffect,useLayoutEffect} from 'react'
import {useQuery} from '@tanstack/react-query'
import {TermPerformanceFilter} from './TermPerformanceFilter'
import {archiveDirection,type ArchiveTimes,changeCsv,changeTask,reviewCell,matchesPerformance,performanceHeaders,performanceCells,type PerformanceFilter} from '@/lib/ads/term-review'
import {dayChanges,selectedTermSummary,matchOperatingProduct,stockMatches,operatingGaps,operatingExposure,operatingTasks,termMoney,sourcePerformance,sourceTotals,sharedSourceTerms,type termSources} from '@/lib/ads/term-insights'
import {ReceiptList} from './ArchivedReceipts'
import {TermTable,OrderCoverage} from './TermExplorer'
import {archiveDayLabel,orderSampleLabel,operatingChecks,productReview,type OrderPeriod} from '@/lib/ads/report-timing'
import type {readSearchReport} from '@/lib/ads/live-report'

export function useOwnerFreshness(accountId:string,enabled=true,accountVersion?:string,recent=false,day?:string){
  const q=useQuery<{orderWindow?:OrderPeriod;previousOrderWindow?:OrderPeriod;orderUpdatedAt?:string|null;stockSyncedAt?:string|null}|null>({
    queryKey:['ads-owner-freshness',accountId,accountVersion,recent,day],enabled,retry:false,networkMode:'always',staleTime:0,refetchOnMount:'always',gcTime:0,refetchInterval:60000,
    queryFn:async({signal})=>{
      const params=new URLSearchParams({accountId})
      if(day)params.set('window',day)
      else if(recent)params.set('window','recent')
      if(accountVersion)params.set('accountVersion',accountVersion)
      const res=await fetch('/api/v1/ads/inventory?'+params,{signal:AbortSignal.any([signal,AbortSignal.timeout(15000)]),cache:'no-store'})
      if(res.redirected||res.status===401)throw Error('LOGIN')
      if(res.status===409)throw Error('CHANGED')
      if(res.status===403||res.status===404)return null
      if(!res.ok)throw Error('UNAVAILABLE')
      return res.json()
    }
  })
  return {
    data:!enabled||q.isError||q.isFetching?null:q.data,
    loading:q.isFetching,
    notice:q.error?.name==='TimeoutError'?'本地订单核对超时，请单独重试。':
      q.error?.message==='CHANGED'?'账户或查询期间已变化，请刷新账户并核对报表日期。':
      q.error?.message==='LOGIN'?'ERP 登录已失效，请重新登录。':q.isError?
      '本地订单查询失败，请稍后重试。':'暂无可核对的同期订单数据，请检查店铺绑定和订单查看权限。',
    retry:()=>q.refetch({cancelRefetch:false})
  }
}

// 仅在用户发起后轮询。离开页面时取消浏览器请求，报告不写入账户历史。
export function OnlineTerms({onManualImport,openLiveGroup,hostCoverage,accountVersion,accountId,accountName,onDraftChange,canReadReceipts=true}:{onManualImport?:(start:string,end:string)=>void;accountVersion?:string;hostCoverage?:ReturnType<typeof useOwnerFreshness>;openLiveGroup?:import('./LiveCampaigns').OpenLiveGroup;canReadReceipts?:boolean;onDraftChange?:(dirty:boolean)=>void;accountId:string;accountName:string}){
  const [lookup,setLookup]=useState(0)
  const [receiptTerm,setReceiptTerm]=useState('')
  const [draft,setDraft]=useState(false)
  const [receiptPending,setReceiptPending]=useState(false)
  const dirty=draft||receiptPending
  useEffect(()=>{onDraftChange?.(dirty)},[dirty,onDraftChange])
  useEffect(()=>{
    if(!dirty)return
    const warn=(event:BeforeUnloadEvent)=>{event.preventDefault();event.returnValue=true}
    window.addEventListener('beforeunload',warn)
    // Next.js 站内链接不触发 beforeunload。下载、另开标签和页内定位保留草稿。
    function guardLink(event:MouseEvent){
      if(event.defaultPrevented||event.button!==0||event.ctrlKey||event.metaKey||event.altKey||event.shiftKey)return
      const link=event.target instanceof Element?event.target.closest('a[href]'):null
      if(!(link instanceof HTMLAnchorElement)||link.hasAttribute('download')||
         (link.target&&link.target!=='_self')||link.origin!==location.origin||
         (link.pathname===location.pathname&&link.search===location.search))return
      if(!window.confirm('离开看板将清空复核草稿和未登记回执。已导出或确定放弃？')){
        event.preventDefault()
        event.stopPropagation()
      }
    }
    document.addEventListener('click',guardLink,true)
    return ()=>{
      document.removeEventListener('click',guardLink,true)
      window.removeEventListener('beforeunload',warn)
    }
  },[dirty])
  function updateDraft(value:boolean){
    setDraft(value)
  }
  function mayLeave(){
    if(dirty&&!window.confirm('本组有复核草稿，切换后会清空。已导出或确定放弃？'))return false
    updateDraft(false)
    return true
  }
  const [scope,setScope]=useState('')
  const [focus,setFocus]=useState({term:'',revision:0})
  const [paused,setPaused]=useState(false)
  const [windowMode,setWindowMode]=useState(hostCoverage?'mature':'today')
  const recent=windowMode==='recent'
  const daily=windowMode==='today'||windowMode==='yesterday'
  const [started,setStarted]=useState(0)
  const period=useRef<{startDate:string;endDate:string}|undefined>(undefined)
  const archiveLabels={
    verified:'已归档，明细和汇总核对通过',
    different:'已有同期间的其他版本，当前明细尚未归档',
    missing:'本期尚未归档，可先导出复核草稿',
    unverified:'归档凭证或明细核对未通过，请先复查'
  }
  const q=useQuery<Awaited<ReturnType<typeof readSearchReport>>&{dayDigest?:string;accountScope?:string;stockScope?:string;exportScope?:string;archive?:keyof typeof archiveLabels}>({
    queryKey:['online-sp-terms',accountId,accountVersion,windowMode,started],enabled:!!started&&!paused,gcTime:0,retry:false,
    refetchOnWindowFocus:false,refetchOnReconnect:false,
    refetchInterval:query=>{
      const data=query.state.data
      if(paused||data?.status!=='pending'||query.state.error)return false
      // 超长 Retry-After 不直接交给浏览器计时器。到达本页上限时只触发本地暂停。
      return Math.min(data.retrySeconds*1000,Math.max(1,started+7200000-Date.now()))
    },
    queryFn:async({signal})=>{
      if(Date.now()-started>=7200000)throw Error('自动检查已暂停，平台可能仍在生成报告。可继续查询原期间，或读取最新窗口。')
      const response=await fetch('/api/v1/ads/live',{method:'POST',signal,cache:'no-store',
        headers:{'Content-Type':'application/json'},body:JSON.stringify({accountId,accountVersion,action:'searchReport',window:windowMode==='mature'?undefined:windowMode,period:period.current})})
      const data=await response.json()
      if(!response.ok){
        if(!signal.aborted&&(data.code==='REPORT_WINDOW_EXPIRED'||data.code==='ACCOUNT_CHANGED'||[401,403].includes(response.status)))period.current=undefined
        throw Error(data.message||'报表读取失败')
      }
      if(data.status==='pending'&&(!Number.isSafeInteger(data.retrySeconds)||data.retrySeconds<1))
        throw Error('平台重试时间异常，已停止自动检查')
      if(!signal.aborted)period.current={startDate:data.startDate,endDate:data.endDate}
      return data
    }
  })
  const snapshotDay=daily&&q.isSuccess&&q.data.status==='ready'?q.data.startDate:undefined
  const [pacificToday,setPacificToday]=useState('')
  useEffect(()=>{
    if(!snapshotDay)return
    const calendar=new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Los_Angeles'})
    const update=()=>setPacificToday(calendar.format(new Date()))
    update()
    const timer=setInterval(update,30000)
    window.addEventListener('focus',update)
    document.addEventListener('visibilitychange',update)
    return ()=>{
      clearInterval(timer)
      window.removeEventListener('focus',update)
      document.removeEventListener('visibilitychange',update)
    }
  },[snapshotDay])
  const targetDay=pacificToday&&windowMode==='yesterday'
    ?new Date(Date.parse(pacificToday)-86400000).toISOString().slice(0,10):pacificToday
  const nextCheck=q.data?.status==='pending'?q.dataUpdatedAt+q.data.retrySeconds*1000:0
  const beyondLimit=nextCheck>=started+7200000
  const localTime=(stamp:number)=>new Date(stamp).toLocaleString('zh-CN',{hour12:false})
  const [returnTarget,setReturnTarget]=useState<HTMLButtonElement|null>(null)
  const [revisionOrigin,rememberOrigin]=useState('')
  const [lookupNotice,notify]=useState('')
  const sources=q.data?.status==='ready'?q.data.sources??[]:[]
  const selected=sources.find(s=>s.label===scope)
  function chooseGroup(label:string,term=''){
    if((scope===label&&!term)||!mayLeave())return false
    setReturnTarget(null)
    rememberOrigin('')
    setLookup(0)
    notify('')
    setScope(label)
    setFocus(previous=>({term,revision:previous.revision+1}))
    return true
  }
  function locate(label:string,term:string,origin?:HTMLButtonElement){
    if(!chooseGroup(label,term))return
    rememberOrigin(origin?JSON.stringify([label,term]):'')
    requestAnimationFrame(()=>document.getElementById('online-term-detail')?.scrollIntoView({block:'start'}))
  }
  const busy=!!started&&!paused&&!q.isError&&q.data?.status!=='ready'
  const localCoverage=useOwnerFreshness(accountId,(daily||recent||!hostCoverage)&&q.data?.status==='ready'&&!q.isError,accountVersion,recent,daily?windowMode:undefined)
  const coverage=daily||recent?localCoverage:hostCoverage??localCoverage
  const currentWindow=coverage.data?.orderWindow
  const aligned=[currentWindow,coverage.data?.previousOrderWindow].find(w=>w&&w.startDate===q.data?.startDate&&w.endDate===q.data?.endDate)
  return <section className="min-w-0 space-y-4 rounded-xl border bg-card p-4">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="font-semibold">亚马逊在线报告 · 美国站商品推广</h2>
      <label className="text-sm">报告期间
        <select aria-label="在线搜索词报告期间" className="ml-2 rounded border bg-background p-2"
          value={windowMode} onChange={e=>{
            if(!mayLeave())return
            setWindowMode(e.target.value)
            period.current=undefined
            setStarted(0);setPaused(false);setScope('');setLookup(0);notify('');setFocus({term:'',revision:0})
          }}>
          <option value="today">美西今天 · V1 当日监控</option>
          <option value="yesterday">美西昨天 · V1 单日</option>
          <option value="recent">日常监控 · 近 7 天（截至美西昨天）</option>
          <option value="mature">归因复盘 · 美西前第 14 至第 8 天</option>
        </select>
      </label>
      <button className="rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground disabled:opacity-50"
        disabled={busy} onClick={()=>{if(!mayLeave())return;period.current=undefined;setPaused(false);setScope('');setFocus({term:'',revision:0});setStarted(Date.now())}}>{busy?(q.data?.status==='pending'?'等待平台报告':'正在读取…'):q.isError&&!period.current?'重新读取最新窗口':'读取平台搜索词报告'}</button>
    </header>
    <p className="text-sm text-muted-foreground">需广告管理权限。{daily?'V1 单日快照，非实时。当天数据尚不完整，销售和订单仍会补记，请勿据此直接否词或降价。':recent?'截至美西昨天的近 7 天，销售和订单仍会补记，请勿仅凭暂时零订单否词或降价。':'读取美西日期前第 14 至第 8 天，共 7 天，预留 7 天归因期。'}金额为美元。仅供本页分析，不写入历史。</p>
    {snapshotDay&&targetDay&&snapshotDay!==targetDay&&<p role="status" className="rounded-md border border-amber-400 p-3 text-sm">
      当前保留的是 {snapshotDay} 的快照。按美西时间，所选期间已变为 {targetDay}。请先保留复核草稿，再点击「读取平台搜索词报告」更新。
    </p>}
    {accountVersion&&<DayLookup live={daily&&q.isSuccess&&!q.isFetching&&q.data.status==='ready'&&
      q.data.rowCount>0&&(q.data.archive==='verified'||q.data.archive==='different')&&q.data.startDate===q.data.endDate&&q.data.dayDigest&&/^[a-f0-9]{64}$/.test(q.data.dayDigest)
      ?{day:q.data.startDate,digest:q.data.dayDigest,sources,locate,setReturnTarget,revisionOrigin,rememberOrigin,online:q.data.archive==='different'?q.data.items:undefined}:undefined} name={accountName} key={accountId+':'+accountVersion} account={accountId} version={accountVersion}/>}
    {q.isError?<div role="alert"  className="space-y-2 text-sm">
      <p>{q.error.message}</p>
      {q.data?.status==='pending'&&q.data.state==='throttled'&&nextCheck>Date.now()&&
        <p>限流等待尚未结束，建议在本地时间 {localTime(nextCheck)} 后再查。</p>}
      {period.current&&<button className="underline" onClick={()=>{setPaused(false);setScope('');setFocus({term:'',revision:0});setStarted(Date.now())}}>
        继续查询 {period.current.startDate} 至 {period.current.endDate}
      </button>}
    </div>:q.data&&<>
      {q.data.accountScope==='blocked'&&<p role="status">请先核对美国站店铺绑定，再刷新账户。订单和库存归属暂未确认。</p>}
      {q.data.accountScope==='missing'&&<p role="status" className="rounded border border-amber-400 p-3 text-sm">
        此账户尚未登记到权限目录。管理员需先登记账户，再为指定运营角色配置账户范围、广告查看和所需订单或库存权限。暂勿按零库存或零订单判断。
      </p>}
      {q.data.accountScope==='conflict'&&<p role="status">账户权限已停用或存在冲突，请管理员复核权限目录。</p>}
      {aligned&&Number.isSafeInteger(aligned.sampled)&&<>
        <OrderCoverage aligned={aligned}/>
        <button type="button" className="text-sm underline" onClick={coverage.retry}>刷新同期店铺订单</button>
      </>}
      {q.data.status==='ready'&&(!aligned||!Number.isSafeInteger(aligned.sampled))&&
        <div role="status" className="rounded-md border border-amber-400 p-3 text-sm">
          {coverage.loading?'正在核对同期订单…':<>
            <p>{!aligned&&currentWindow?
              `报表与店铺订单期间不同，不能直接对比。店铺订单统计为美西 ${currentWindow.startDate} 至 ${currentWindow.endDate}，当前报告仍按原期间查询。`:
              coverage.notice+' 缺少数据不能按零订单计算。'}</p>
            <button type="button" className="underline" onClick={coverage.retry}>仅重试本地订单核对</button>
          </>}
        </div>}
      <p role="status">{q.data.startDate} 至 {q.data.endDate} · {q.data.status==='ready'?q.data.rowCount+' 行明细':
        q.data.state==='throttled'?'平台限流':q.data.state==='queued'?'平台排队中':'平台生成中'}</p>
      {q.data.platformReceipt&&<p className="text-sm text-muted-foreground">
        亚马逊报告编号尾号 {q.data.platformReceipt.reportSuffix}
        {q.data.platformReceipt.platformCreatedAt&&<> · 平台创建时间（本地）{localTime(Date.parse(q.data.platformReceipt.platformCreatedAt))}</>}
      </p>}
      {q.data.status==='pending'&&<div className="flex flex-wrap items-center gap-3 rounded-md bg-muted p-3 text-sm">
        {onManualImport&&<button type="button" className="underline" onClick={()=>{
          if(q.data?.status==='pending')onManualImport(q.data.startDate,q.data.endDate)
        }}>已有同期间文件？打开手动导入</button>}
        <span className="w-full">此处显示最近一次查询结果。暂停或关闭页面后，亚马逊仍可能完成报告。手动下载请前往亚马逊广告「效果衡量与报告 → 报告」。</span>
        {q.data.ageMinutes!=null&&<span>提交至今 {q.data.ageMinutes} 分钟</span>}
        {(q.data.ageMinutes??0)>=120&&q.data.platformReceipt&&
          <span role="status" className="w-full font-medium">平台报告已等待至少 2 小时。请核对报告编号尾号和日期，继续查询原报告，避免重复申请。</span>}
        <span>本页上次收到状态 {new Date(q.dataUpdatedAt).toLocaleString('zh-CN')}</span>
        <span>{paused?'已暂停本页查询，平台任务仍可能继续':q.isFetching?'正在检查平台状态…':
          beyondLimit?'本页将在下次检查前暂停，建议在 '+localTime(nextCheck)+' 后再查。':
          '下次检查约 '+localTime(nextCheck)+'，本页最晚检查至 '+localTime(started+7200000)}</span>
        {!paused&&q.data.state==='throttled'&&<span>平台已限制请求频率，请勿反复提交。{!q.data.platformReceipt&&'本次未取得亚马逊报告编号，无法确认创建状态。'}</span>}
        <button type="button" className="underline" disabled={q.isFetching}
          onClick={()=>{if(paused)setStarted(Date.now());setPaused(!paused)}}>{paused?'继续查询原报告':'暂停自动检查'}</button>
      </div>}
      {q.data.status==='ready'&&<>
        {q.data.downloadedAt&&<p className="text-sm text-muted-foreground">
          {q.data.cachedResult?'复用已下载报告':'报告下载完成'} · 本地时间 {new Date(q.data.downloadedAt).toLocaleString('zh-CN')}。下载后 15 分钟内重复读取可复用同一份报告。
        </p>}
        <p className="rounded-md bg-muted p-3 text-sm" role="status">
          读取报告时{q.data.version?' · 版本 '+q.data.version.slice(0,15):''} · {q.data.rowCount===0?'本期未返回搜索词明细':daily?'单日监控 · '+(q.data.archive?archiveLabels[q.data.archive]:'本次只读，单日归档状态未核实'):q.data.archive?archiveLabels[q.data.archive]:'归档状态尚未核实'}
        </p>
        {daily&&q.data.rowCount===0&&<p role="status" className="rounded border p-3 text-sm">
          {q.data.archive==='different'?'同日已有归档明细，请先核对历史版本。':q.data.archive==='missing'?'未找到同日归档明细。':'同日归档明细尚未核实。'}
          本次空结果不能证明花费为零或搜索词消失，不生成变化建议。
        </p>}
        {(!daily||q.data.rowCount!==0)&&<>
        {(!!sources.length||q.data.dayDigest)&&q.data.checked&&<p className="text-sm text-muted-foreground">
          {q.data.checked.join('，')}。未匹配的词仍需核实。
        </p>}
        {!!sources.length&&<Operations recheckOrders={coverage.retry} reportKey={q.data.dayDigest||q.data.version||'未核实'} exportScope={q.data.exportScope} stockScope={q.data.stockScope} accountId={accountId} accountVersion={accountVersion} coverage={aligned} key={started} sources={sources} account={accountName} from={q.data.startDate} to={q.data.endDate}
          mature={windowMode==='mature'} complete={q.data.configurationComplete===true}
          choose={locate}
          open={openLiveGroup}/>}
        {!!sources.length&&<GroupOverview key={"groups-"+started} account={accountName} from={q.data.startDate} to={q.data.endDate} sources={sources} current={scope} choose={chooseGroup}/>}
        {sources.length?<label id="online-term-detail" className="block scroll-mt-24 text-sm">广告活动 / 广告组
          <select className="ml-2 max-w-full rounded-md border bg-background p-2" value={scope}
            onChange={e=>chooseGroup(e.target.value)}>
            <option value="">全部来源（{sources.length} 个广告组）</option>
            {sources.map(s=><option key={s.label} value={s.label}>{s.label}</option>)}
          </select>
        </label>:<p>本报告缺少完整来源信息，仅展示账户汇总。</p>}
        {returnTarget&&<button type="button" className="rounded border px-3 py-2 text-sm" onClick={()=>{
          if(!returnTarget.isConnected||!returnTarget.closest('details[open]')){setReturnTarget(null);return}
          returnTarget.focus({preventScroll:true})
          returnTarget.scrollIntoView({block:'center',inline:'nearest'})
        }}>返回原变化词 · {focus.term}</button>}
        {selected?.ref&&openLiveGroup&&<div className="flex flex-wrap gap-3 text-sm">
          <button type="button" className="underline" onClick={()=>notify(openLiveGroup(selected.ref!,'keywords'))}>查看本组实时关键词</button>
          <button type="button" className="underline" onClick={()=>notify(openLiveGroup(selected.ref!,'targets'))}>查看本组实时定向</button>
          <span>按活动与广告组编号关联，当前设置不代表报告期间的设置。</span>
          {lookupNotice&&<span role="status">{lookupNotice}</span>}
        </div>}
        {canReadReceipts&&process.env.NEXT_PUBLIC_ADS_TERM_RECEIPTS_DEV==='1'&&q.data.version&&(!scope||selected?.ordinal)&&<div className="space-y-2">
          {q.data.archive!=='verified'&&<p className="text-sm">可以重新核对归档。仅查询当前版本，不会将同期间其他版本的回执套用到本报告。</p>}
          <button className="text-sm underline" onClick={()=>{
            if(receiptPending&&!window.confirm('收起回执会清空勾选。若正在登记，请重新打开核对结果。确认收起？'))return
            setReceiptTerm('');setLookup(lookup===started?0:started)}}>
            {lookup===started?'收起归档回执':selected?'查询本广告组归档回执':'查询同版本归档回执（全部广告组）'}
          </button>
          {lookup!==started&&focus.term&&focus.term.length<=512&&selected&&<button className="ml-3 break-all text-sm underline" onClick={()=>{
            setReceiptTerm(focus.term);setLookup(started)
          }}>查询本组原定位词回执「{focus.term}」</button>}
          {lookup===started&&<ReceiptList onSelectionChange={setReceiptPending} initialTerm={receiptTerm} key={q.data.version+scope} accountId={accountId} reportId={q.data.version} group={selected?.ordinal}/>}
        </div>}
        <TermTable period={{from:q.data.startDate,to:q.data.endDate,ordinal:selected?.ordinal}} onDraftChange={updateDraft} key={JSON.stringify([started,scope,focus.revision])} initialTerm={focus.term} source={[accountName,q.data.startDate,q.data.endDate,selected?.label??'全部来源'].join(' · ')}
          group={selected?.label} configurationComplete={q.data.configurationComplete} online data={{items:selected?.items??q.data.items,excluded:0,issues:[]}}/>
        </>}
      </>}
    </>}
  </section>
}

function GroupOverview({account,from,to,sources,current,choose}:{account:string;from:string;to:string;sources:ReturnType<typeof termSources>;current:string;choose:(label:string,term?:string)=>void}){
  const [search,setSearch]=useState('')
  const [order,setOrder]=useState<'zeroSpend'|'zeroShare'|'spend'|'sales'|'acos'>('zeroSpend')
  const [page,setPage]=useState(0)
  const [pinned,setPinned]=useState<number[]>([])
  const [comparing,setComparing]=useState(false)
  const selectedGroups=useMemo(()=>new Set(pinned),[pinned])
  function toggle(ordinal:number){
    const next=selectedGroups.has(ordinal)?pinned.filter(n=>n!==ordinal):[...pinned,ordinal]
    setPinned(next)
    if(comparing){
      setPage(0)
      if(!next.length)setComparing(false)
    }
  }
  const [performance,setPerformance]=useState<PerformanceFilter>({})
  const totals=useMemo(()=>sourcePerformance(sources),[sources])
  const rows=useMemo(()=>totals.filter(r=>comparing?selectedGroups.has(r.ordinal):matchesPerformance(r,performance)&&r.label.toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a,b)=>(b[order]??-1)-(a[order]??-1)||b.spend-a.spend||a.ordinal-b.ordinal),[totals,search,order,performance,comparing,selectedGroups])
  const size=10
  const summary=useMemo(()=>sourceTotals(rows),[rows])
  const overlap=useMemo(()=>comparing&&selectedGroups.size>1?sharedSourceTerms(sources,selectedGroups):[],[comparing,sources,selectedGroups])
  function download(){
    if(!rows.length)return
    const labels={zeroShare:'无销售词花费占比',zeroSpend:'无销售词花费',sales:'销售额',spend:'花费',acos:'ACoS'}
    const filters=performanceCells(comparing?{}:performance)
    const csv=[
      ['账户','美西开始日','美西结束日','来源序号','活动 / 广告组','搜索词数','花费 USD','7 天销售额 USD','ACoS %','无销售词数','无销售词花费 USD','无销售词花费占比 %','点击','7 天订单','转化率 %','导出范围','搜索条件','降序指标',...performanceHeaders.slice(0,-1)],
      ...rows.map(r=>[account,from,to,r.ordinal,r.label,r.terms,r.spend,r.sales,r.acos?.toFixed(2),r.zeroTerms,r.zeroSpend,r.zeroShare?.toFixed(2),r.clicks,r.orders,r.conversion?.toFixed(2),comparing?'跨页对比':'匹配全部',comparing?'':search.trim(),labels[order],...filters])
    ].map(row=>row.map(reviewCell).join(',')).join('\r\n')
    saveCsv(csv,'美国站广告组表现-'+from+'-'+to+'.csv')
  }
  return <details className="rounded-lg border p-3 text-sm">
    <summary className="cursor-pointer font-medium">广告组表现 · {sources.length} 组</summary>
    <p className="my-2 text-muted-foreground">仅统计本报告搜索词。无销售词花费按组内同词合并后计算，请核对 7 天归因进度再做决定。</p>
    <div className="flex flex-wrap items-center gap-2">
      <button className="rounded border px-3 py-2 disabled:opacity-50" disabled={!pinned.length} aria-pressed={comparing}
        onClick={()=>{setComparing(!comparing);setPage(0)}}>{comparing?'返回筛选':'对比已选广告组（'+pinned.length+'）'}</button>
      {!!pinned.length&&<button className="underline" onClick={()=>{setPinned([]);setComparing(false);setPage(0)}}>清空对比</button>}
      {!comparing&&<input aria-label="查找活动或广告组"  placeholder="查找活动或广告组" className="max-w-full rounded border bg-background p-2" value={search}
        onChange={e=>{setSearch(e.target.value);setPage(0)}}/>}
      <select aria-label="广告组排序" className="rounded border bg-background p-2" value={order}
        onChange={e=>{setOrder(e.target.value as typeof order);setPage(0)}}>
        <option value="zeroSpend">无销售词花费从高到低</option><option value="zeroShare">无销售词花费占比从高到低</option><option value="spend">花费从高到低</option>
        <option value="sales">销售额从高到低</option><option value="acos">ACoS 从高到低</option>
      </select>
      <button className="rounded border px-3 py-2 disabled:opacity-50" disabled={!rows.length} onClick={download}>{comparing?'导出对比':'导出匹配的全部'} {rows.length} 组</button>
    </div>
    {comparing?<p className="mt-2">对比包含跨页勾选的全部广告组，暂不应用搜索和效果筛选。</p>:<div className="mt-3"><TermPerformanceFilter label="广告组效果筛选"  value={performance}
      onChange={value=>{setPerformance(value);setPage(0)}}/></div>}
    {rows.length?<p className="my-2 tabular-nums">匹配 {rows.length} 组 · 花费 ${termMoney(summary.spend)} · 7 天销售额 ${termMoney(summary.sales)} · ACoS {summary.acos===null?'—':summary.acos.toFixed(1)+'%'}</p>
      :<p role="status">没有匹配的广告组，请调整搜索条件。</p>}
    {!!rows.length&&<p className="mb-2 tabular-nums">无销售词花费合计 ${termMoney(summary.zeroSpend)} · 占比 {summary.zeroShare===null?'—':summary.zeroShare.toFixed(1)+'%'}</p>}
    <div className="overflow-x-auto">
      <table className="w-full min-w-[920px] text-right tabular-nums" aria-label="广告组效果明细">
        <thead><tr className="border-b"><th>对比</th><th className="py-2 text-left">活动 / 广告组</th><th>搜索词</th><th>点击</th><th>7 天订单</th><th>转化率</th><th>花费</th><th>7 天销售额</th><th>ACoS</th><th>无销售词花费</th><th>占比</th><th/></tr></thead>
        <tbody>{rows.slice(page*size,(page+1)*size).map(row=><tr key={row.ordinal} className="border-b">
          <td><input type="checkbox" aria-label={'对比 '+row.label} checked={selectedGroups.has(row.ordinal)} onChange={()=>toggle(row.ordinal)}/></td>
          <td className="max-w-56 break-all py-2 text-left">{row.label}</td><td>{row.terms}</td>
          <td>{row.clicks}</td><td>{row.orders??'—'}</td><td>{row.conversion===null?'—':row.conversion.toFixed(2)+'%'}</td>
          <td>${termMoney(row.spend)}</td><td>${termMoney(row.sales)}</td><td>{row.acos===null?'—':row.acos.toFixed(1)+'%'}</td>
          <td>${termMoney(row.zeroSpend)}（{row.zeroTerms} 词）</td><td>{row.zeroShare===null?'—':row.zeroShare.toFixed(1)+'%'}</td>
          <td><button className="text-primary underline" disabled={current===row.label} onClick={()=>choose(row.label)}>{current===row.label?'当前组':'复核该组'}</button></td>
        </tr>)}</tbody>
      </table>
    </div>
    {comparing&&selectedGroups.size>1&&<OverlapReview choose={choose} key={pinned.join(',')} overlap={overlap} account={account} from={from} to={to}/>}
    {rows.length>size&&<div className="mt-2 flex gap-3">
      <button disabled={!page} onClick={()=>setPage(page-1)}>上一页广告组</button>
      <span>{page+1} / {Math.ceil(rows.length/size)}</span>
      <button disabled={(page+1)*size>=rows.length} onClick={()=>setPage(page+1)}>下一页广告组</button>
    </div>}
  </details>
}

function saveCsv(csv:string,filename:string){
    const url=URL.createObjectURL(new Blob(['\uFEFF',csv],{type:'text/csv;charset=utf-8'}))
    const link=document.createElement('a')
    link.href=url
    link.download=filename
    link.click()
    setTimeout(()=>URL.revokeObjectURL(url),30000)
  }

function OverlapReview({overlap,account,from,to,choose}:{choose:(label:string,term:string)=>void;overlap:ReturnType<typeof sharedSourceTerms>;account:string;from:string;to:string}){
  const [query,setQuery]=useState('')
  const [page,setPage]=useState(0)
  const size=10
  const [mixedOnly,setMixedOnly]=useState(false)
  const matches=useMemo(()=>overlap.filter(item=>(!mixedOnly||item.mixed)&&item.term.toLowerCase().includes(query.trim().toLowerCase())),[overlap,query,mixedOnly])
  function download(){
    if(!matches.length)return
    const csv=[
      ['账户','美西开始日','美西结束日','重复搜索词','来源序号','活动 / 广告组','点击','7 天订单','花费 USD','7 天销售额 USD','ACoS %','同组关键词配置','组间销售表现分化','仅看表现分化','搜索条件'],
      ...matches.flatMap(item=>item.lines.map(line=>[account,from,to,item.term,line.ordinal,line.label,line.clicks,line.orders,
        line.spend,line.sales,line.acos?.toFixed(2),line.keywordState??'待核实',item.mixed?'是':'否',mixedOnly?'是':'否',query.trim()]))
    ].map(row=>row.map(reviewCell).join(',')).join('\r\n')
    saveCsv(csv,'美国站跨组重复搜索词-'+from+'-'+to+'.csv')
  }
  return <details className="mt-3 rounded border p-3">
    <summary className="cursor-pointer">跨组重复搜索词 · {overlap.length} 个</summary>
    <p className="my-2 text-muted-foreground">按合计花费降序排列。相同搜索词在多组出现，不足以判断竞价冲突。导出每个词在各组的明细。</p>
    <div className="mb-2 flex flex-wrap gap-2">
      <input className="max-w-full rounded border bg-background p-2" aria-label="查找跨组搜索词" placeholder="查找跨组搜索词" value={query}
        onChange={e=>{setQuery(e.target.value);setPage(0)}}/>
      <label className="flex items-center gap-2"><input type="checkbox" checked={mixedOnly} onChange={e=>{setMixedOnly(e.target.checked);setPage(0)}}/>仅看部分组有销售、部分组花费无销售的词</label>
      <button className="rounded border px-3 py-2 disabled:opacity-50" disabled={!matches.length} onClick={download}>导出全部匹配词（{matches.length}）</button>
    </div>
    {matches.slice(page*size,(page+1)*size).map(item=><div key={item.term} className="break-all border-t py-2 tabular-nums">
      <strong>{item.term}</strong> · {item.lines.length} 组 · 花费 ${termMoney(item.spend)} · 7 天销售额 ${termMoney(item.sales)}
      {item.mixed&&<span className="ml-2 text-amber-700">组间销售表现分化</span>}
      {item.lines.map(line=><p key={line.ordinal}>{line.label} · 花费 ${termMoney(line.spend)} / 销售 ${termMoney(line.sales)} · 点击 {line.clicks} · 订单 {line.orders??'—'} · {line.keywordState??'配置待核实'}
        <button className="ml-2 text-primary underline" aria-label={'复核 '+line.label+' 的 '+line.term} onClick={()=>choose(line.label,line.term)}>定位到组内复核</button>
      </p>)}
    </div>)}
    {!matches.length&&<p>没有匹配的跨组搜索词。</p>}
    {matches.length>size&&<div className="mt-2 flex gap-3">
      <button disabled={!page} onClick={()=>setPage(page-1)}>上一页重复词</button>
      <span>{page+1} / {Math.ceil(matches.length/size)}</span>
      <button disabled={(page+1)*size>=matches.length} onClick={()=>setPage(page+1)}>下一页重复词</button>
    </div>}
  </details>
}

function Operations({recheckOrders,reportKey,stockScope,exportScope,accountId,accountVersion,coverage,sources,account,from,to,mature,complete,choose,open}:{
  recheckOrders:ReturnType<typeof useOwnerFreshness>['retry']
  reportKey:string;stockScope?:string;exportScope?:string;accountId:string;accountVersion?:string;coverage?:OrderPeriod;sources:import('@/lib/ads/term-insights').OperatingSources;account:string;from:string;to:string;mature:boolean;complete:boolean
  choose:(label:string,term:string)=>void;open?:import('./LiveCampaigns').OpenLiveGroup
}){
  const lifetime=useRef<AbortController|null>(null)
  useLayoutEffect(()=>{
    const owner=new AbortController()
    lifetime.current=owner
    return ()=>owner.abort()
  },[reportKey,from,to,accountId,accountVersion,stockScope,exportScope])
  const [goal,setGoal]=useState(''),[minimum,setMinimum]=useState('10')
  const [confirmed,confirmWindow]=useState(false),[filter,setFilter]=useState('')
  const [picked,pick]=useState(new Set<string>()),[page,setPage]=useState(0)
  const [message,show]=useState('')
  const valid=Number(goal)>0&&Number.isFinite(Number(goal))&&Number.isSafeInteger(Number(minimum))&&Number(minimum)>0
  const [product,setProduct]=useState('')
  const [enabledOnly,setEnabledOnly]=useState(false)
  const [multiple,setMultiple]=useState(false)
  const [withoutSales,setWithoutSales]=useState(false)
  const allTasks=useMemo(()=>operatingTasks(sources,Number(goal),Number(minimum),mature&&confirmed,complete),[sources,goal,minimum,mature,confirmed,complete])
  const [stockFilter,setStockFilter]=useState('')
  const missingGroup=(value:string)=>value==='推广商品未核验'||value==='未找到推广商品'
  const groupOnly=missingGroup(stockFilter)
  function selectStock(reason:string){
    if(missingGroup(reason)){setProduct('');setEnabledOnly(false);setMultiple(false)}
    setStockFilter(reason);setFilter('');reset()
  }
  const inventory=useQuery({
    queryKey:['promoted-stock',accountId,accountVersion,stockScope],enabled:!!stockScope,retry:false,gcTime:0,networkMode:'always',
    refetchInterval:60000,refetchOnWindowFocus:'always',
    queryFn:async({signal})=>{
      const response=await fetch('/api/v1/ads/live',{method:'POST',signal:AbortSignal.any([signal,AbortSignal.timeout(15000)]),cache:'no-store',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({accountId,accountVersion,action:'promotedStock',scope:stockScope})})
      if(response.status===409&&(await response.json().catch(()=>null))?.code==='REPORT_WINDOW_EXPIRED')
        throw Error('日报跨日')
      if(response.redirected||[401,403,409].includes(response.status)||
        (response.ok&&!response.headers.get('content-type')?.includes('application/json')))throw Error('库存授权失效')
      if(!response.ok)throw Error('库存未核验')
      const {stock}=await response.json()
      const products=sources.flatMap(s=>s.products??[])
      if(!Array.isArray(stock)||stock.length!==products.length||stock.some(v=>typeof v!=='string'))throw Error('库存未核验')
      return new Map<string,string>(products.map((p,i)=>[JSON.stringify([p.sku,p.asin]),stock[i]]))
    }
  })
  const visible=inventory.isSuccess&&!inventory.isFetching?inventory.data:undefined
  const inventoryLifetime=useRef<AbortController|null>(null)
  useLayoutEffect(()=>{
    const owner=new AbortController()
    inventoryLifetime.current=owner
    return ()=>owner.abort()
  },[visible,stockScope,reportKey,accountId,accountVersion,page,filter,product,enabledOnly,multiple,withoutSales,stockFilter,goal,minimum,confirmed])
  const {gaps,count:affected,spend:affectedSpend}=useMemo(()=>operatingGaps(sources,visible),[sources,visible])
  const tasks=useMemo(()=>stockFilter&&inventory.isFetching?[]:allTasks.filter(t=>matchOperatingProduct(t,product,enabledOnly,multiple,withoutSales,stockFilter,visible)),[allTasks,product,enabledOnly,multiple,withoutSales,stockFilter,visible,inventory.isFetching])
  const list=useMemo(()=>filter?tasks.filter(t=>t.action===filter):tasks,[filter,tasks])
  const totals=useMemo(()=>list.length?selectedTermSummary(list.map(t=>t.item),'筛选合计'):'当前筛选无待办',[list])
  const exposure=useMemo(()=>operatingExposure(list),[list])
  const selected=list.filter(t=>picked.has(t.id))
  const lastStock=useRef(visible)
  useLayoutEffect(()=>{
    if(inventory.isFetching)return
    const previous=lastStock.current
    lastStock.current=visible
    if(!stockFilter)return
    setPage(current=>Math.min(current,Math.max(0,Math.ceil(list.length/8)-1)))
    if(!picked.size)return
    const kept=new Set(selected.filter(t=>groupOnly||previous===visible||!!visible&&
      stockMatches(t,product,enabledOnly,stockFilter,previous)===stockMatches(t,product,enabledOnly,stockFilter,visible)
    ).map(t=>t.id))
    if(kept.size!==picked.size){
      pick(kept)
      show('库存核查结果已变化，已取消 '+(picked.size-kept.size)+' 项勾选，请核对后再导出。')
    }
  },[stockFilter,inventory.isFetching,list,visible,picked,product,enabledOnly,groupOnly])
  const productLabel=(t:typeof tasks[number],values:Map<string,string>|undefined)=>!t.products?'推广商品未核验':!t.products.length?'未找到启用或暂停商品':
    t.products.map(p=>[p.state==='ENABLED'?'启用':'暂停',p.sku||'SKU 待核对',p.asin||'ASIN 待核对',values?.has(JSON.stringify([p.sku,p.asin]))?'FBA '+values.get(JSON.stringify([p.sku,p.asin])):'库存未核验'].join(' · ')).join('；')
  const matchedStock=(t:typeof tasks[number],values?:Map<string,string>)=>stockMatches(t,product,enabledOnly,stockFilter,values)
  const checks=operatingChecks({startDate:from,endDate:to},coverage)
  const checkText=orderSampleLabel({startDate:from,endDate:to},coverage)+'。'+(checks.length?checks.join('；'):'仍需逐项核对推广商品库存和利润')
  function reset(){setPage(0);pick(new Set());show('')}
  const [downloadSummary,setDownloadSummary]=useState('')
  const selection=useRef(picked)
  const exporting=useRef<AbortController|null>(null)
  const [checking,setChecking]=useState(false)
  useLayoutEffect(()=>{
    selection.current=picked
    setDownloadSummary('')
    setChecking(false)
    return ()=>{
      selection.current=new Set()
      exporting.current?.abort()
      exporting.current=null
    }
  },[picked,accountId,accountVersion,reportKey,from,to,stockScope,exportScope])
  async function exportList(){
    if(exporting.current||!selected.length||!lifetime.current)return
    const controller=new AbortController()
    setDownloadSummary('')
    exporting.current=controller
    setChecking(true)
    try{
      await checkedExport(AbortSignal.any([controller.signal,lifetime.current.signal]))
    }finally{
      if(exporting.current===controller){exporting.current=null;setChecking(false)}
    }
  }
  async function checkedExport(signal:AbortSignal){
    show('')
    const fresh=stockScope?await inventory.refetch():null
    if(!signal||signal.aborted||selection.current!==picked)return
    const values=fresh?.isSuccess&&fresh.fetchStatus==="idle"?fresh.data:undefined
    if(fresh?.error?.name==='TimeoutError'){
      show('库存核对超时，未导出。请刷新库存并重新核对勾选。');return
    }
    if(fresh?.error?.message==='日报跨日'){
      pick(new Set());show('美西日期已变化，已停止导出。请重新读取日报后核对库存。');return
    }
    if(fresh?.error?.message==='库存授权失效'){
      pick(new Set());show('无法核实账户权限或报表已过期，已停止导出。请刷新账户并重新读取报表。');return
    }
    if(stockFilter&&!groupOnly&&!values){
      pick(new Set());show('库存重读失败，已停止导出。请重新读取报表后筛选库存。');return
    }
    if(stockFilter&&selected.some(t=>!matchOperatingProduct(t,product,enabledOnly,multiple,withoutSales,stockFilter,values)||
      matchedStock(t,visible)!==matchedStock(t,values))){
      pick(new Set());show('库存核查结果已变化，已停止导出，请重新勾选。');return
    }
    if(coverage){
      const latest=await recheckOrders()
      if(signal.aborted||selection.current!==picked)return
      const sample=latest.isSuccess&&latest.fetchStatus==='idle'?
        [latest.data?.orderWindow,latest.data?.previousOrderWindow].find(w=>w?.startDate===from&&w.endDate===to):undefined
      if(!sample||JSON.stringify(sample)!==JSON.stringify(coverage)){
        show('同期订单样本或查看权限已变化，已停止导出。请核对最新提示后再导出。')
        return
      }
    }
    // 订单回读可能跨过美西午夜或权限失效点，下载前重新验证原范围。
    if(!values||coverage){
      let verified=false,crossed=false
      const deadline=AbortSignal.timeout(10000)
      try{
        const scope=exportScope||stockScope
        if(scope){
          const response=await fetch('/api/v1/ads/live',{method:'POST',cache:'no-store',signal:AbortSignal.any([signal,deadline]),
            headers:{'Content-Type':'application/json'},body:JSON.stringify({accountId,accountVersion,action:'verifyExport',scope})})
          if(response.status===409)crossed=(await response.json())?.code==='REPORT_WINDOW_EXPIRED'
          verified=response.ok&&!response.redirected&&(await response.json()).verified===true
        }
      }catch{}
      if(signal.aborted||selection.current!==picked)return
      if(deadline.aborted){show('报表权限核对超时，未导出。可重新点击导出。');return}
      if(crossed){pick(new Set());show('美西日期已变化，已停止导出。请重新读取日报。');return}
      if(!verified){pick(new Set());show('未能确认报表权限，已停止导出，请重新读取报表。');return}
    }
    const table=[['账户','开始','结束','广告活动 / 广告组','搜索词','运营待办','依据与核查步骤','实时匹配状态','点击','花费 USD','销售 USD','7 天订单','目标 ACoS %','最低点击','目标花费差额 USD','归因确认','店铺样本核查事项（非搜索词归因）','本组当前推广商品（非销售归因）','来源明细版本（非审批凭证）','推广商品筛选','仅匹配启用商品','仅多商品组','仅有花费无销售','商品与利润核查','库存筛选','报告内广告组序号','合并导出时的核对规则','命中库存筛选的商品及依据'],
      ...selected.map(t=>[account,from,to,t.label,t.item.term,t.action,t.why,t.item.keywordState??'待核实',t.item.clicks,t.item.spend,t.item.sales,t.item.orders??'未提供',goal,minimum,t.gap??'',mature&&confirmed?'已确认':'未结束或未确认',checkText,productLabel(t,values),reportKey,product.trim(),enabledOnly?'是':'否',multiple?'是':'否',withoutSales?'是':'否',productReview(t.products,values),stockFilter||"全部",t.ordinal,reportKey==='未核实'?'版本未核实，勿跨文件合计':'同账户同期间同版本按组序号与搜索词去重，花费未按商品分摊',matchedStock(t,values)])]
    saveCsv(table.map(row=>row.map(reviewCell).join(',')).join('\r\n'),'搜索词运营待办-'+from+'-'+to+'.csv')
    const items=selected.map(t=>t.item)
    const missing=items.filter(item=>item.orders==null).length
    setDownloadSummary('已请求下载 · '+selectedTermSummary(items,'文件明细')+
      (missing?' · '+missing+' 项缺订单数，勿将已知订单小计当作合计。':''))
  }
  return <section aria-label="搜索词运营待办" className="min-w-0 space-y-3 rounded-lg border p-3 text-sm">
    <div className="flex flex-wrap items-baseline justify-between gap-2"><h3 className="text-base font-semibold">搜索词运营待办</h3>
      <span>{sources.length} 个广告组 · 匹配 {tasks.length} / {allTasks.length} 项，按花费降序</span></div>
    <aside className="rounded-md bg-muted p-3">
      <strong>加投前核查 · 店铺样本</strong>
      <p>{checkText}</p>
      <p className="text-xs text-muted-foreground">店铺样本不能证明某个搜索词对应商品的可售数量或利润。请核对推广 ASIN 后再决定。</p>
    </aside>
    {!!gaps.length&&<div className="flex flex-wrap items-center gap-3">
      <span>全报表商品核查 · 去重后 {affected} 组 · 涉及花费 ${affectedSpend.toFixed(2)}</span>
      {gaps.map(g=><button key={g.reason} type="button" className="rounded border px-2 py-1"
        onClick={()=>{setProduct('');setMultiple(false);setEnabledOnly(g.enabled);setWithoutSales(false);selectStock(g.reason)}}>
        {g.enabled?'启用商品 · ':''}{g.reason} · {g.count} 组 · 花费 ${g.spend.toFixed(2)}
      </button>)}
      <p className="w-full text-xs">点击查看对应待办。各项可能重叠，花费按广告组统计，不能直接认定为损失。</p>
    </div>}
    <p>{mature?'确认归因完成并填写目标后，可筛选需核价、转精准及无销售的词。':'短期数据用于检查流量和追踪转化。请切换到归因复盘后再判断调价或否词。'}</p>
    <div className="flex flex-wrap items-center gap-3">
      <label>运营目标 ACoS % <input className="w-20 rounded border p-1" type="number" min="0" step="any" value={goal} onChange={e=>{setGoal(e.target.value);setFilter('');reset()}}/></label>
      <label>点击门槛 <input className="w-16 rounded border p-1" type="number" min="1" value={minimum} onChange={e=>{setMinimum(e.target.value);setFilter('');reset()}}/></label>
      {mature&&<label><input type="checkbox" checked={confirmed} onChange={e=>{confirmWindow(e.target.checked);setFilter('');reset()}}/> 已确认本期销售归因完整</label>}
    </div>
    <div className="flex flex-wrap items-center gap-3">
      <label>推广商品 <input type="search" placeholder="SKU 或 ASIN" disabled={groupOnly} className="rounded border p-1" value={product}
        onChange={e=>{setProduct(e.target.value);setFilter('');reset()}}/></label>
      <label><input type="checkbox" disabled={groupOnly} checked={enabledOnly} onChange={e=>{setEnabledOnly(e.target.checked);setFilter('');reset()}}/> 仅匹配启用商品</label>
      <label>FBA 库存筛选 <select value={stockFilter} onChange={e=>selectStock(e.target.value)}>
        <option value="">全部库存状态</option>
        <optgroup label="同店库存" disabled={!stockScope}>
          <option>启用商品库存待核查</option>
          <option>零库存</option><option>未核实</option><option>商品标识待核对</option>
          <option>缺同店快照</option><option>快照过期或异常</option>
        </optgroup>
        <option>推广商品未核验</option><option>未找到推广商品</option>
      </select></label>
      {stockScope&&<button type="button" disabled={checking||inventory.isFetching} className="underline disabled:opacity-50"
        onClick={()=>{show('');void inventory.refetch()}}>刷新推广商品库存</button>}
      {inventory.isError&&!inventory.isFetching&&<span role="status">{inventory.error.message==='日报跨日'
        ?'美西日期已变化，请重新读取日报后核对库存。':inventory.error.message==='库存授权失效'
        ?'库存访问已失效，请重新读取报表。':'未能读取推广商品库存，请刷新库存。'}</span>}
      {stockFilter&&inventory.isFetching&&<span>正在核对库存…</span>}
      <label><input type="checkbox" disabled={groupOnly} checked={multiple} onChange={e=>{setMultiple(e.target.checked);setFilter('');reset()}}/> 仅多商品组</label>
      <label><input type="checkbox" checked={withoutSales} onChange={e=>{setWithoutSales(e.target.checked);setFilter('');reset()}}/> 仅有花费无销售</label>
      <button type="button" className="underline" onClick={()=>{setProduct('');setStockFilter('');setEnabledOnly(false);setMultiple(false);setFilter('');reset()}}>清除商品筛选</button>
    </div>
    {withoutSales&&<p>销售额暂为零的待办已按花费降序排列。归因未完整时请先跟踪转化，勿据此直接否词。</p>}
    {multiple&&<p>多商品组按不同 SKU 与 ASIN 组合计数。勾选仅匹配启用商品后，至少需要两个启用组合。</p>}
    {groupOnly&&<p>请先核对广告组的推广配置。缺少商品明细时无法按 SKU、启用状态或多商品组匹配，也无法判断库存。</p>}
    {stockFilter==='启用商品库存待核查'&&<p>汇总启用商品的零库存、标识和快照问题。同一待办只列一次，可跨页勾选导出。</p>}
    {(product.trim()||enabledOnly||multiple)&&<p role="status">按当前推广配置筛选，未核验的广告组不参与。每条待办只计一次，花费和销售额未按商品分摊。</p>}
    <div className="flex flex-wrap gap-2">{['',...new Set(tasks.map(t=>t.action))].map(action=>
      <button type="button" key={action} className="rounded border px-2 py-1 aria-pressed:bg-primary aria-pressed:text-primary-foreground"
        aria-pressed={filter===action} onClick={()=>{setFilter(action);reset()}}>{action||'全部待办'} ({action?tasks.filter(t=>t.action===action).length:tasks.length})</button>)}</div>
    <div className="flex flex-wrap items-center gap-3">
      <p className="w-full tabular-nums">{totals}</p>
      {exposure.multiple>0&&<p className="w-full">筛选命中 {exposure.groups} 组，其中多商品组 {exposure.multiple} 组，涉及花费 ${exposure.spend.toFixed(2)}，已计入筛选合计。按不同商品分别导出时，同组同词可能重复。</p>}
      <label><input type="checkbox" disabled={!list.length} checked={!!list.length&&selected.length===list.length} onChange={e=>pick(new Set(e.target.checked?list.map(t=>t.id):[]))}/> 跨页勾选全部匹配待办</label>
      {!!selected.length&&<span>{selectedTermSummary(selected.map(t=>t.item))}</span>}
      <button type="button" disabled={checking||!selected.length} className="rounded bg-primary px-3 py-2 text-primary-foreground disabled:opacity-50" onClick={exportList}>导出运营待办（{selected.length}）</button>
      {checking&&<span role="status">正在核对导出权限与库存…</span>}
      {downloadSummary&&<p role="status" className="w-full tabular-nums">{downloadSummary}</p>}
    </div>
    {valid&&<p>差额 = 花费 − 销售额 × 目标 ACoS。正数表示高于目标，不代表预计节省金额。</p>}
    <div className="divide-y">{list.slice(page*8,page*8+8).map(t=><div key={t.id} className="flex flex-wrap items-center gap-3 py-3">
      <label className="min-w-0 flex-1 basis-52 break-all"><input type="checkbox" aria-label={'勾选待办 '+t.label+' '+t.item.term} checked={picked.has(t.id)} onChange={e=>{const ids=new Set(picked);if(e.target.checked)ids.add(t.id);else ids.delete(t.id);pick(ids)}}/> <b>{t.item.term}</b>
        <span className="block text-xs text-muted-foreground">{t.label} · {t.item.keywordState||'匹配状态待核实'}</span></label>
      <details className="min-w-0 basis-44 break-all text-xs">
        <summary className="cursor-pointer underline">{t.products?'本组推广商品（'+t.products.length+'）':'推广商品未核验'}</summary>
        {stockFilter&&!groupOnly&&<p className="font-semibold">库存筛选命中 · {matchedStock(t,visible)||'待核验'}</p>}
        <p>{productLabel(t,visible)}</p>
        <p>{productReview(t.products,visible)}</p>
        <p>库存为读取时同店快照，广告配置不代表该词的成交商品。</p>
      </details>
      <div className="basis-52">{t.item.clicks} 点击 · 花费 {termMoney(t.item.spend)}<br/>销售 {termMoney(t.item.sales)}{t.gap!==null&&' · 差额 '+termMoney(t.gap)}</div>
      <div className="basis-52"><b>{t.action}</b><p className="text-xs">{t.why}</p></div>
      <div className="flex flex-wrap gap-2"><button type="button" className="underline" onClick={()=>choose(t.label,t.item.term)}>定位复核</button>
        {open&&t.ref&&<>
        <button type="button" className="underline" disabled={inventory.isFetching} onClick={e=>show(open(t.ref!,'budget',{origin:e.currentTarget,
          signal:inventoryLifetime.current!.signal,term:t.item.term,from,to,products:productLabel(t,visible)})||'')}>查活动预算</button>
        <button type="button"  className="underline" onClick={()=>show(open(t.ref!,'keywords',{signal:lifetime.current!.signal,term:t.item.term,from,to,products:productLabel(t,undefined)})||'')}>查关键词</button>
        <button type="button" className="underline" onClick={()=>show(open(t.ref!,'targets',{signal:lifetime.current!.signal,term:t.item.term,from,to,products:productLabel(t,undefined)})||'')}>查定向</button></>}</div>
    </div>)}</div>
    {list.length>8&&<div className="flex gap-3"><button disabled={!page} onClick={()=>setPage(page-1)}>上一页待办</button>
      <span>{page+1} / {Math.ceil(list.length/8)}</span><button disabled={(page+1)*8>=list.length} onClick={()=>setPage(page+1)}>下一页待办</button></div>}
    {message&&<p role="status">{message}</p>}
    <p className="text-xs text-muted-foreground">仅供人工复核。切换筛选或修改目标会清空勾选，导出不会修改亚马逊广告。</p>
  </section>
}

export function ViewerArchive({account,version,name}:{account:string;version?:string;name:string}){
  return <div className="space-y-2 text-sm">
    <p>当前权限可查看已导入的搜索词报告。实时查询需要广告管理权限。</p>
    {version?<><p>按日期查看单日归档需要同一角色具备广告查看和该账户范围权限。无法读取时，请管理员核对账户绑定和角色授权。</p>
      <DayLookup key={JSON.stringify([account,version])} account={account} version={version} name={name} readOnly/>
    </>:<p role="status">账户版本尚未核实，请刷新账户后查看单日归档。</p>}
  </div>
}

type RevisionGroups={revisionOrigin:string;rememberOrigin:(key:string)=>void;sources:ReturnType<typeof termSources>;locate:(label:string,term:string,origin:HTMLButtonElement)=>void;setReturnTarget:(target:HTMLButtonElement|null)=>void}
function DayLookup({account,version,name,readOnly=false,live}:{live?:RevisionGroups&{day:string;digest:string;online?:DayItems};account:string;version:string;name:string;readOnly?:boolean}){
  const [input,edit]=useState(''),[digest,select]=useState('')
  const [day,setDay]=useState(''),[page,setPage]=useState(1)
  const [base,pin]=useState(''),[blocked,block]=useState(false)
  const [detached,retain]=useState('')
  const [latestNotice,notifyLatest]=useState('')
  const finding=useRef<AbortController|null>(null)
  useEffect(()=>()=>finding.current?.abort(),[account,version])
  const attempt=useRef(0)
  function selectVersion(key:string){
    finding.current?.abort()
    finding.current=null
    notifyLatest('')
    attempt.current++
    retain('')
    edit(key)
    select(key)
  }
  function reset(date:string,n=1){block(false);if(!date||date!==day)pin('');setDay(date);setPage(n);selectVersion('')}
  async function findLatest(){
    reset('')
    const request=new AbortController()
    finding.current=request
    notifyLatest('正在核对近 30 天归档…')
    try{
      const params=new URLSearchParams({accountId:account,accountVersion:version,latestDay:'1'})
      const res=await fetch('/api/v1/ads/terms?'+params,{cache:'no-store',signal:AbortSignal.any([request.signal,AbortSignal.timeout(15000)])})
      if(!res.ok)throw Error()
      const result=await res.json()
      if(request.signal.aborted)return
      if(result.day===null){notifyLatest('近 30 天未找到本次绑定的单日归档，请管理员核对归档任务。不能按零花费计算。');return}
      if(typeof result.day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(result.day)||new Date(result.day).toISOString().slice(0,10)!==result.day)throw Error()
      reset(result.day)
      notifyLatest('近 30 天最新单日归档为美西 '+result.day+'。请选择版本核对。')
    }catch{
      if(!request.signal.aborted)notifyLatest('无法确认最新归档，请核对登录、账户权限和归档凭证。')
    }
  }
  const history=useQuery<{more:boolean;versions:{digest:string;at:string;terms:number;rowCount:number}[]}>({
    queryKey:['ads-day-versions',account,version,day,page],enabled:!!day,gcTime:0,retry:false,
    refetchInterval:query=>query.state.error?false:60000,
    refetchOnWindowFocus:query=>query.state.error?false:'always',
    refetchOnReconnect:query=>!query.state.error,
    queryFn:async({signal})=>{
      const params=new URLSearchParams({accountId:account,accountVersion:version,day,page:String(page)})
      const res=await fetch('/api/v1/ads/terms?'+params,{signal,cache:'no-store'})
      if(!res.ok)throw Error('unavailable')
      const data=await res.json()
      if(data.day!==day||data.page!==page||!Array.isArray(data.versions))throw Error('unverified')
      return data
    }
  })
  useLayoutEffect(()=>{
    // An unavailable list invalidates both pins. A later refresh must not reopen old selections.
    if(day&&history.isError&&(base||digest)){
      pin('')
      selectVersion('')
    }
  },[day,history.isError,base,digest])
  const list=day&&history.isSuccess&&history.fetchStatus==='idle'?history.data:null
  const q=useDayVersion(account,version,digest)
  const comparison=useDayVersion(account,version,base)
  // 重查时保留本地勾选，但撤下明细及操作。版本缺失或权限失败会卸载对应组件。
  const checking=q.fetchStatus!=='idle'||!!day&&history.fetchStatus!=='idle'
  const moved=!!day&&!!digest&&history.isSuccess&&!history.data.versions.some(v=>v.digest===digest)
  const verified=digest&&q.isSuccess&&(!day||history.isSuccess&&q.data.day===day&&(!moved||detached===digest))?q.data:null
  useLayoutEffect(()=>{
    if(!moved||q.isError){
      attempt.current++
      retain('')
    }
  },[moved,q.isError])
  async function recheckVersion(){
    if(digest!==input){selectVersion(input);return}
    const token=++attempt.current
    const result=await q.refetch()
    if(token===attempt.current&&moved&&result.isSuccess&&result.fetchStatus==='idle'&&result.data.day===day)retain(digest)
  }
  const reference=base&&comparison.isSuccess&&comparison.data.day===day?comparison.data:null
  async function swapVersions(){
    if(!verified||!reference||checking||comparison.fetchStatus!=='idle'||digest===base)return
    if(!window.confirm('对调后将清空本页两个版本的筛选和勾选，已登记的待办仍属于原对比方向。确认对调？'))return
    const token=++attempt.current
    const [a,b]=await Promise.all([comparison.refetch(),q.refetch()])
    if(token!==attempt.current)return
    if(!a.isSuccess||!b.isSuccess||a.fetchStatus!=='idle'||b.fetchStatus!=='idle'||a.data.day!==day||b.data.day!==day){
      reset('')
      block(true)
      return
    }
    pin(digest)
    selectVersion(base)
    retain(base)
  }
  const changes=useMemo(()=>verified&&reference&&base!==digest?dayChanges(reference.items,verified.items):null,[verified,reference,base,digest])
  const panel=useRef<HTMLDetailsElement>(null)
  function openLive(){
    if(!live||!panel.current)return
    if((base||digest&&digest!==live.digest)&&!window.confirm('切换到在线报告对应的归档将清空当前归档对比和勾选，继续吗？'))return
    panel.current.open=true
    if(day===live.day&&page===1)void history.refetch()
    if(digest===live.digest)void q.refetch()
    pin('')
    reset(live.day)
    if(!live.online)selectVersion(live.digest)
    panel.current.scrollIntoView({block:'nearest'})
  }
  return <>
    {live&&<button type="button" className="rounded border px-3 py-2 text-sm" onClick={openLive}>
      {live.online?'选择同日归档对比在线修订':'核对在线报告同版归档'} · 美西 {live.day}
    </button>}
    <details ref={panel} className="rounded border p-3 text-sm" onToggle={e=>{if(!e.currentTarget.open)reset('')}}>
    <summary className="cursor-pointer">按运营待办版本核对单日归档</summary>
    <button type="button" className="mt-2 rounded border px-2 py-1" onClick={findLatest}>查找近 30 天最新单日归档</button>
    {latestNotice&&<p role="status">{latestNotice}</p>}
    <div className="my-2 flex flex-wrap gap-3">
      {[false,true].map(previous=><button type="button" className="rounded border px-2 py-1" key={String(previous)}
        onClick={()=>{
          const date=archiveDayLabel(new Date(),previous)
          if(day===date&&page===1)void history.refetch()
          reset(date)
        }}>{previous?'美西昨天归档':'美西今天归档'}</button>)}
    </div>
    <label className="my-2 block">美西归档日期 <input type="date" className="rounded border px-2" value={day} onChange={e=>reset(e.target.value)}/></label>
    {blocked&&<p role="alert">归档或权限无法核实，已取消导出并清除旧结果。请重新核对。</p>}
    {base&&<p>对比基准 {base.slice(0,12)} · 可翻页选择另一个版本。 <button type="button" className="underline" onClick={()=>{attempt.current++;pin('')}}>取消对比</button></p>}
    {base&&(comparison.isError||comparison.isSuccess&&comparison.data.day!==day)&&
      <p role="status">基准版本已无法核验，已隐藏差异。请核对账户权限和美西日期。</p>}
    {base&&<button type="button" className="underline disabled:opacity-50" disabled={checking||comparison.fetchStatus!=='idle'}
      onClick={()=>{
        void comparison.refetch({cancelRefetch:false})
        if(digest&&digest!==base)void q.refetch({cancelRefetch:false})
      }}>{digest&&digest!==base?'重新核验两版归档':'重新核验基准版'}</button>}
    {day&&<button type="button" className="underline" disabled={history.isFetching} onClick={()=>void history.refetch()}>刷新单日版本列表</button>}
    {day&&history.isFetching&&<p>正在核对该日归档…</p>}
    {day&&history.isError&&<p role="status">无法核实该日期的归档，请核对账户和查看权限。</p>}
    {list&&live?.online&&live.day===day&&!base&&<p>选择一个归档版本作为基准，查看本次在线报告的变化。</p>}
    {list&&<div className="space-y-2">
      {!list.versions.length&&<p>该页未找到已归档版本，不能据此判断为零花费。</p>}
      {list.versions.map(v=><button type="button" key={v.digest} aria-pressed={v.digest===digest}
        className="block w-full rounded border p-2 text-left aria-pressed:border-primary"
        onClick={()=>selectVersion(v.digest)}>
        查看版本 {v.digest.slice(0,12)} · 本地归档时间 {new Date(v.at).toLocaleString('zh-CN')} · {v.rowCount} 行 · {v.terms} 个搜索词</button>)}
      {(page>1||list.more)&&<div className="flex gap-3"><button type="button" disabled={page===1} onClick={()=>reset(day,page-1)}>上一页版本</button>
        <span>第 {page} 页</span><button type="button" disabled={!list.more} onClick={()=>reset(day,page+1)}>下一页版本</button></div>}
    </div>}
    {list&&moved&&<div role="status" className="rounded border p-2">
      所选版本 {digest.slice(0,12)} 已移出本页。
      {verified?'已按原版本重新核验，当前仍查看原快照。':<>已隐藏明细，未自动切换版本。
        <button type="button" disabled={checking} className="underline" onClick={recheckVersion}>重新核验并打开原版本</button></>}
    </div>}
    <p className="my-2">也可粘贴单日待办 CSV 的“来源明细版本”列。仅查询 ERP 已归档快照，不会向亚马逊申请报告。</p>
    <div className="flex flex-wrap gap-2">
      <input aria-label="单日来源明细版本" className="min-w-0 flex-1 rounded border px-2" value={input}
        onChange={e=>{reset('');edit(e.target.value.trim())}}/>
      <button type="button" className="rounded border px-3 py-1 disabled:opacity-50" disabled={!/^[a-f0-9]{64}$/.test(input)||q.isFetching}
        onClick={recheckVersion}>核对单日版本</button>
    </div>
    {digest&&q.isFetching&&<p>正在核验账户和归档…</p>}
    {digest&&(q.isError||!!day&&q.isSuccess&&q.data.day!==day)&&<p role="status">无法核实该版本。请核对账户、归档状态和查看权限。</p>}
    {verified&&<>
      {!checking&&day&&base!==digest&&<button type="button" className="my-2 rounded border px-3 py-1" onClick={()=>pin(digest)}>将所选版本设为对比基准</button>}
      {changes&&reference&&<button type="button" className="ml-2 rounded border px-3 py-1 disabled:opacity-50"
        disabled={checking||comparison.fetchStatus!=='idle'} onClick={swapVersions}>对调基准版和所选版</button>}
      {!base&&live?.online&&live.day===day&&verified.day===day&&digest!==live.digest&&
        <OnlineRevision checking={checking} revisionOrigin={live.revisionOrigin} rememberOrigin={live.rememberOrigin} setReturnTarget={live.setReturnTarget} sources={live.sources} locate={live.locate} key={digest+live.digest} archived={verified.items} current={live.online} source={digest} target={live.digest}/>}
      {changes&&reference&&<DayDifferences times={{baseAt:reference.archivedAt,selectedAt:verified.archivedAt}} checking={checking||comparison.fetchStatus!=='idle'} readOnly={readOnly} invalidate={()=>{reset('');block(true)}} key={base+digest} changes={changes} account={account} version={version} name={name} day={day} base={base} digest={digest}/>}
      <DaySelection checking={checking} key={digest} account={account} version={version} name={name} digest={digest} day={verified.day} items={verified.items}
        invalidate={()=>{reset('');block(true)}}/>
    </>}
  </details></>
}


type DayItems=import('@/lib/ads/term-insights').TermItem[]
async function freshDay(account:string,version:string,key:string,day:string,signal:AbortSignal,expectedAt?:string):Promise<DayItems>{
  const params=new URLSearchParams({accountId:account,accountVersion:version,reportId:'spd_'+key})
  const res=await fetch('/api/v1/ads/terms?'+params,{cache:'no-store',signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])})
  if(!res.ok)throw Error()
  const data=await res.json()
  if(data.day!==day||data.digest!==key||expectedAt&&data.archivedAt!==expectedAt||!Array.isArray(data.items))throw Error()
  return data.items
}

function DaySelection({checking,account,version,name,day,digest,items,invalidate}:{checking:boolean;account:string;version:string;name:string;day:string;digest:string;items:DayItems;invalidate:()=>void}){
  const [filter,search]=useState(''),[termPage,go]=useState(1)
  const [performance,setPerformance]=useState<PerformanceFilter>({})
  const [picked,pick]=useState(new Set<string>()),[saving,setSaving]=useState(false)
  const pending=useRef<AbortController|null>(null)
  useLayoutEffect(()=>{
    if(checking)setSaving(false)
    return ()=>{pending.current?.abort();pending.current=null}
  },[checking])
  if(checking)return null
  const matches=items.filter(t=>t.term.toLowerCase().includes(filter.trim().toLowerCase())&&matchesPerformance(t,performance))
  function clear(){go(1);pick(new Set())}
  async function download(){
    if(!picked.size||pending.current)return
    const controller=new AbortController()
    pending.current=controller
    setSaving(true)
    try{
      const fresh=await freshDay(account,version,digest,day,controller.signal)
      if(controller.signal.aborted)return
      if(JSON.stringify(fresh)!==JSON.stringify(items))throw Error()
      const rows=matches.filter(t=>picked.has(t.term))
      if(rows.length!==picked.size)throw Error()
      const table=[['账户','美西日期','来源明细版本','搜索词','点击','花费 USD','7 天销售 USD','7 天订单','查询条件',...performanceHeaders.slice(0,-1),'人工决定','执行回执'],
        ...rows.map(t=>[name,day,digest,t.term,t.clicks,t.spend,t.sales,t.orders??'未提供',filter.trim(),...performanceCells(performance),'',''])]
      saveCsv(table.map(r=>r.map(reviewCell).join(',')).join('\r\n'),'单日搜索词复核-'+day+'.csv')
    }catch{if(!controller.signal.aborted)invalidate()}
    finally{if(pending.current===controller)pending.current=null;if(!controller.signal.aborted)setSaving(false)}
  }
  return <fieldset disabled={saving} className="min-w-0 space-y-2">
      <p className="my-2">美西 {day} · 历史快照 · 匹配 {matches.length} 个搜索词，每页 50 个。销售归因可能仍有变化。</p>
      {matches.length>0&&<p className="mb-2 tabular-nums">{selectedTermSummary(matches,'筛选合计')}</p>}
      <input aria-label="筛选归档搜索词"  className="rounded border px-2 py-1" placeholder="筛选归档搜索词" value={filter} onChange={e=>{clear();search(e.target.value)}}/>
      <TermPerformanceFilter label="单日归档效果筛选" value={performance} onChange={v=>{clear();setPerformance(v)}}/>
      <div className="flex flex-wrap items-center gap-3">
        <label><input type="checkbox" disabled={!matches.length} checked={!!matches.length&&picked.size===matches.length}
          onChange={e=>pick(new Set(e.target.checked?matches.map(t=>t.term):[]))}/> 跨页勾选全部匹配归档词</label>
        <button type="button" disabled={saving||!picked.size} className="rounded border px-3 py-1 disabled:opacity-50" onClick={download}>
          导出单日复核清单（{picked.size}）</button>
        <span>修改筛选会清空勾选。导出前重新核对版本和权限。</span>
      </div>
      <div className="overflow-auto"><table className="w-full text-right"><thead><tr><th>选择</th><th className="text-left">搜索词</th><th>点击</th><th>花费 USD</th><th>销售 USD</th></tr></thead>
        <tbody>{matches.slice((termPage-1)*50,termPage*50).map(t=><tr key={t.term}><td><input type="checkbox" aria-label={'勾选归档词 '+t.term} checked={picked.has(t.term)}
          onChange={e=>{const next=new Set(picked);if(e.target.checked)next.add(t.term);else next.delete(t.term);pick(next)}}/></td><td className="break-all text-left">{t.term}</td><td>{t.clicks}</td><td>{termMoney(t.spend)}</td><td>{termMoney(t.sales)}</td></tr>)}</tbody>
      </table></div>
      {matches.length>50&&<div className="flex gap-3">
        <button type="button" disabled={termPage===1} onClick={()=>go(termPage-1)}>上一页归档搜索词</button>
        <span>第 {termPage} / {Math.ceil(matches.length/50)} 页</span>
        <button type="button" disabled={termPage*50>=matches.length} onClick={()=>go(termPage+1)}>下一页归档搜索词</button>
      </div>}
  </fieldset>
}

function useDayVersion(account:string,version:string,digest:string){
  return useQuery<{day:string;archivedAt:string;items:import('@/lib/ads/term-insights').TermItem[]}>({
    queryKey:['ads-day-history',account,version,digest],enabled:!!digest,gcTime:0,retry:false,
    refetchInterval:query=>query.state.error?false:60000,
    refetchOnWindowFocus:query=>query.state.error?false:'always',
    refetchOnReconnect:query=>!query.state.error,
    queryFn:async({signal})=>{
      const params=new URLSearchParams({accountId:account,accountVersion:version,reportId:'spd_'+digest})
      const res=await fetch('/api/v1/ads/terms?'+params,{signal,cache:'no-store'})
      if(!res.ok)throw Error('unavailable')
      const data=await res.json()
      if(data.digest!==digest||!Array.isArray(data.items)||typeof data.day!=='string'||
        !/^\d{4}-\d{2}-\d{2}$/.test(data.day)||!Number.isFinite(Date.parse(data.day))||
        new Date(data.day).toISOString().slice(0,10)!==data.day)throw Error('unverified')
      return data
    }
  })
}

function OnlineRevision({archived,current,source,target,sources,locate,setReturnTarget,revisionOrigin,rememberOrigin,checking}:RevisionGroups&{checking:boolean;archived:DayItems;current:DayItems;source:string;target:string}){
  const groups=useMemo(()=>{
    const map=new Map<string,Map<string,string>>()
    const seen=new Set<string>(),ambiguous=new Set<string>()
    for(const group of sources){
      if(seen.has(group.label))ambiguous.add(group.label)
      seen.add(group.label)
    }
    for(const group of sources){
      if(!group.label||ambiguous.has(group.label))continue
      for(const item of group.items){
        const key=item.term.trim().toLowerCase()
        const matches=map.get(key)??new Map<string,string>()
        matches.set(group.label,item.term)
        map.set(key,matches)
      }
    }
    return map
  },[sources])
  const changes=useMemo(()=>dayChanges(archived,current),[archived,current])
  const [reason,filter]=useState(''),[page,go]=useState(0)
  useLayoutEffect(()=>()=>rememberOrigin(''),[reason,page,rememberOrigin])
  // Keep only the filter and page during revalidation. Detaching the focused
  // group's ref removes the return action until the same authorized row mounts.
  if(checking)return null
  const rows=reason?changes.filter(row=>row.reason===reason):changes
  return <section aria-label="在线修订预览" className="my-3 space-y-2 rounded bg-muted p-3">
    <strong>在线报告减归档基准 · {changes.length} 个搜索词有变化</strong>
    <p>在线 {target.slice(0,12)} · 归档 {source.slice(0,12)}。在线版本尚未核实归档，仅供预览。归因可能延迟，单边出现的词不计算差值。</p>
    {!!changes.length&&<label>筛选在线变化 <select value={reason} onChange={e=>{filter(e.target.value);go(0)}}>
      <option value="">全部变化</option>
      {[...new Set(changes.map(c=>c.reason))].map(value=><option key={value}>{value}</option>)}
    </select></label>}
    <div className="overflow-auto"><table className="w-full text-right">
      <thead><tr>{['搜索词','变化','在线广告组复核','归档花费 USD','在线花费 USD','花费差 USD','点击差','订单差','销售差 USD'].map(h=><th key={h}>{h}</th>)}</tr></thead>
      <tbody>{rows.slice(page*25,page*25+25).map(r=><tr key={r.term}>
        <td className="break-all text-left">{r.term}</td><td>{r.reason.replace('所选版','在线版').replace('基准版','归档版')}</td>
        <td className="min-w-40 text-left">{!r.after?'仅归档出现':!groups.has(r.term.trim().toLowerCase())?'在线来源待核实':
          Array.from(groups.get(r.term.trim().toLowerCase())!,([label,term])=>
            <button key={label} ref={revisionOrigin===JSON.stringify([label,term])?setReturnTarget:undefined}
              type="button" className="block break-all underline" onClick={e=>locate(label,term,e.currentTarget)}>定位复核 · {label}</button>)}</td>
        {[r.before?.spend,r.after?.spend,r.spend,r.clicks,r.orders,r.sales].map((value,i)=><td key={i}>{value??'—'}</td>)}
      </tr>)}</tbody>
    </table></div>
    {rows.length>25&&<div className="flex gap-3">
      <button type="button" disabled={!page} onClick={()=>go(page-1)}>上一页变化</button>
      {page+1} / {Math.ceil(rows.length/25)}
      <button type="button" disabled={(page+1)*25>=rows.length} onClick={()=>go(page+1)}>下一页变化</button>
    </div>}
  </section>
}

function DayDifferences({times,checking,changes,account,version,name,day,base,digest,invalidate,readOnly}:{times:ArchiveTimes;checking:boolean;readOnly:boolean;invalidate:()=>void;changes:ReturnType<typeof dayChanges>;account:string;version:string;name:string;day:string;base:string;digest:string}){
  const [picked,pick]=useState(new Set<string>())
  const [saving,setSaving]=useState(false)
  const inflight=useRef<AbortController|null>(null)
  useLayoutEffect(()=>{
    if(checking)setSaving(false)
    return ()=>{inflight.current?.abort();inflight.current=null}
  },[checking])
  async function exportChanges(){
    if(inflight.current||!picked.size)return
    const controller=new AbortController()
    inflight.current=controller
    setSaving(true)
    try{
      const [a,b]=await Promise.all([base,digest].map(key=>freshDay(account,version,key,day,controller.signal,key===base?times.baseAt:times.selectedAt)))
      const rows=dayChanges(a,b).filter(r=>picked.has(r.term)&&(!reason||reason===r.reason))
      if(rows.length!==picked.size)throw Error()
      if(!controller.signal.aborted)saveCsv(changeCsv(name,day,base,digest,rows,times),'单日差异复核待办-'+day+'.csv')
    }catch{
      if(!controller.signal.aborted)invalidate()
    }finally{
      if(inflight.current===controller)inflight.current=null
      if(!controller.signal.aborted)setSaving(false)
    }
  }
  const position=useRef<TaskPosition|null>(null)
  const checkpoint=useRef<TaskRecovery|null>(null)
  const [page,next]=useState(0),[reason,choose]=useState('')
  if(checking)return null
  const filtered=reason?changes.filter(c=>c.reason===reason):changes
  const delta=(v:number|null)=>v===null?'—':v>0?'+'+v:String(v)
  return <section aria-label="同日版本对账" className="my-3 space-y-2 rounded bg-muted p-3">
    <strong>所选版减基准版 · {changes.length} 个搜索词有变化</strong>
    <p>基准 {base.slice(0,12)} · {times.baseAt} ／ 所选 {digest.slice(0,12)} · {times.selectedAt}</p>
    <p className="font-medium">{archiveDirection(times)}。归档时间为 UTC，先后顺序不一定等同于平台生成顺序。</p>
    <p>金额为美元。只在一版出现的词不计算差值。转化变化可能涉及延迟归因，仍需核实。</p>
    {!!changes.length&&<label>差异类型 <select className="rounded border px-2 py-1" disabled={saving} value={reason} onChange={e=>{choose(e.target.value);next(0);pick(new Set())}}>
      <option value="">全部变化（{changes.length}）</option>
      {[...new Set(changes.map(c=>c.reason))].map(r=><option key={r} value={r}>{r}（{changes.filter(c=>c.reason===r).length}）</option>)}
    </select></label>}
    {!!changes.length&&<div className="my-2 flex flex-wrap items-center gap-3">
      <label><input type="checkbox" disabled={saving} checked={!!filtered.length&&picked.size===filtered.length}
        onChange={e=>pick(new Set(e.target.checked?filtered.map(r=>r.term):[]))}/> 跨页选择全部匹配差异</label>
      <button type="button" disabled={saving||!picked.size} onClick={exportChanges} className="rounded bg-primary px-3 py-1 text-primary-foreground disabled:opacity-50">
        {saving?'正在核对两版归档':'导出差异复核待办（'+picked.size+'）'}</button>
      <span>仅供人工复核，不会修改投放。</span>
    </div>}
    {!readOnly&&process.env.NEXT_PUBLIC_ADS_DAY_TASKS_DEV==='1'&&<DayTasks checkpoint={checkpoint} position={position} scope={{account,version,day,base,digest}} picked={picked}/>}
    {!!changes.length&&<div className="overflow-auto"><table className="w-full text-right">
      <thead><tr>{['搜索词','变化','复核待办','基准花费','所选花费','基准销售','所选销售','曝光差','点击差','花费差','订单差','销售差'].map(h=><th key={h}>{h}</th>)}</tr></thead>
      <tbody>{filtered.slice(page*25,page*25+25).map(r=><tr key={r.term}><td><label><input type="checkbox" disabled={saving} checked={picked.has(r.term)} onChange={e=>{
          const ids=new Set(picked);if(e.target.checked)ids.add(r.term);else ids.delete(r.term);pick(ids)
        }}/> {r.term}</label></td><td>{r.reason}</td><td className="min-w-44 text-left">{changeTask(r,times)}</td>
        {[r.before?.spend,r.after?.spend,r.before?.sales,r.after?.sales].map((v,i)=><td key={'value'+i}>{v??'—'}</td>)}
        {[r.impressions,r.clicks,r.spend,r.orders,r.sales].map((v,i)=><td key={i}>{delta(v)}</td>)}</tr>)}</tbody>
    </table></div>}
    {filtered.length>25&&<div className="flex gap-2"><button type="button" disabled={!page} onClick={()=>next(page-1)}>上一页差异</button>
      <span>{page+1} / {Math.ceil(filtered.length/25)}</span><button type="button" disabled={(page+1)*25>=filtered.length} onClick={()=>next(page+1)}>下一页差异</button></div>}
  </section>
}

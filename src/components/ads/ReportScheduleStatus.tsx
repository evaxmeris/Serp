'use client'
import {precedingWeek} from '@/lib/ads/report-timing'
import {termMoney} from '@/lib/ads/term-insights'
import {Results} from './TermExplorer'
import {useQuery} from '@tanstack/react-query'
import {ReportGrantPanel} from './ReportGrantPanel'
import {useEffect,useRef,useState} from 'react'

const evidence={
  'missing-receipt':'本委托暂无完成回执','invalid-receipt':'完成回执或关联凭证异常',
  'invalid-empty':'空报告凭证缺失或不符',missing:'未找到归档',different:'归档版本不一致',
  unverified:'归档明细或导入凭证未通过核验',verified:'完成回执 · 归档核验通过',empty:'空报告凭证核验通过'
}
const pollLabels={queued:'上次查询时平台排队中',processing:'上次查询时平台处理中',throttled:'上次请求受平台限流',
  pending:'已保存任务',conflict:'同一期间同时存在任务断点和完成凭证，已停止续查，请核对原任务。',invalid:'轮询记录异常，请核对',review:'任务超出自动续查范围，请核对原期间'}
type Metrics={terms:number;clicks:number;orders:number|null;spend:number;sales:number;acos:number|null}
type Week={analysisKey?:string;startDate:string;endDate:string;metrics:Metrics}
type Poll={startDate?:string;endDate?:string;state:keyof typeof pollLabels;window?:string;retryAt?:string|null}
const runLabels={
  locked:'连续 10 分钟认领冲突，请核查运行任务',stalled:'已等待至少 2 小时，请核对平台队列和限流',
  verified:'已复查历史归档',empty:'空报告',ready:'完成',busy:'任务已被认领',queued:'排队',processing:'平台处理中',
  throttled:'平台限流',stale:'超过 15 分钟未更新，请检查宿主机',account:'请核对美国站授权',
  checkpoint:'请复核原任务断点',reconcile:'请核对广告账户绑定、归档明细与回执',grant:'请重新核对委托',
  configuration:'请检查调度配置',platform:'平台报表异常',failed:'执行失败，请检查调度服务'
}
const messages={
  managementOff:'开发环境未开启委托管理，暂时无法选择独立审批人。请管理员在 3001 开发服务开启 ADS_REPORT_GRANTS_DEV 后刷新。此开关不会启动调度或变更广告。',
  login:'登录已失效，请重新登录 ERP 后核对自动归档。',
  changed:'归档版本或授权已变化，已隐藏旧结果。请刷新调度状态再核对。',
  denied:'当前登录或账户授权无法读取归档，已隐藏旧结果。请核对登录和账户权限。',
  unavailable:'当前账户无法查询自动归档。请管理员核对美国站绑定和开发环境的委托管理开关。手动读取报告不会开启定时归档。',
  checking:'正在重新核验调度和归档权限…',
  disabled:'调度已关闭。可直接通过 API 读取报告，关闭页面后不会自动归档。请展开「管理归档委托」核对审批，再配置调度。',
  missing:'当前账户未绑定可查看的报表委托。',
  invalid:'委托已失效或版本变化，请核对审批及账户授权。',
  token:'调度凭证未正确配置，请检查独立凭证。',
  waiting:'委托尚未到生效时间。',
  configured:'调度配置已核对，尚未确认宿主机是否在运行。',
  running:'任务已认领，等待归档结果。',
  timeout:'调度状态读取超时，已隐藏上次结果。请刷新调度状态，无需重新提交报告。',
  error:'状态读取失败，请重试。'
}
export function ReportScheduleStatus({accountId,accountVersion}:{accountId:string;accountVersion?:string}){
  return <AccountSchedule accountVersion={accountVersion} key={JSON.stringify([accountId,accountVersion])} accountId={accountId}/>
}

function AccountSchedule({accountId,accountVersion}:{accountId:string;accountVersion?:string}){
  const [status,setStatus]=useState<keyof typeof messages>()
  const [days,setDays]=useState<{window:'today'|'yesterday';day:string;run:{at:string;state:keyof typeof runLabels}|null}[]>([])
  const [host,setHost]=useState<{at:string;state:keyof typeof runLabels}|null>(null)
  const [poll,setPoll]=useState<Poll|null>(null)
  const [opened,setOpened]=useState<string>()
  const [windows,setWindows]=useState<{analysisKey?:string;startDate:string;endDate:string;completedAt:string|null;verification:keyof typeof evidence;metrics?:Metrics}[]>([])
  const [weekIssue,setWeekIssue]=useState<string>()
  const [baseline,setBaseline]=useState<Week>()
  const [nonce,refresh]=useState(0)
  function invalidateReport(code:number){
    setWindows([]);setOpened(undefined);setBaseline(undefined);setPoll(null);setHost(null);setDays([]);setWeekIssue(undefined)
    setStatus(code===409?'changed':'denied')
  }
  useEffect(()=>{
    const controller=new AbortController()
    const timer=setTimeout(()=>{
      controller.abort()
      setWindows([]);setBaseline(undefined);setOpened(undefined);setStatus('timeout')
    },30000)
    setStatus(old=>old?'checking':undefined);setPoll(null);setHost(null);setDays([]);setWeekIssue(undefined)
    fetch('/api/v1/ads/report-grants?statusFor='+encodeURIComponent(accountId),{
      cache:'no-store',signal:controller.signal
    }).then(async response=>{
      if(controller.signal.aborted)return
      if(response.redirected||[401,403,404].includes(response.status)){
        setWindows([]);setOpened(undefined);setBaseline(undefined)
        setStatus(response.redirected||response.status===401?'login':response.status===403?'denied':'unavailable')
        return
      }
      if(!response.ok)throw Error()
      const {status,windows,poll,hostRun,dailyRuns,baseline,baselineIssue}=await response.json()
      if(controller.signal.aborted)return
      if(!controller.signal.aborted&&hostRun&&Object.hasOwn(runLabels,hostRun.state))setHost(hostRun)
      if(!controller.signal.aborted&&poll&&Object.hasOwn(pollLabels,poll.state))setPoll(poll)
      if(controller.signal.aborted)return
      if((status==='configured'||status==='running')&&Array.isArray(dailyRuns)&&dailyRuns.length===2&&
        dailyRuns.every((d,i)=>d?.window===(i?'yesterday':'today')&&/^\d{4}-\d{2}-\d{2}$/.test(d.day)&&
          (d.run===null||d.run&&Object.hasOwn(runLabels,d.run.state)&&Number.isFinite(Date.parse(d.run.at)))))setDays(dailyRuns)
      const current=(status==='configured'||status==='running')&&Array.isArray(windows)?windows:[]
      setWindows(current)
      setBaseline(undefined)
      if(current[0]?.verification==='verified'&&current[0].metrics&&poll?.state!=='invalid'&&poll?.state!=='conflict'){
        const expected=precedingWeek(current[0])
        if(!baselineIssue&&baseline?.metrics&&expected.startDate===baseline.startDate&&expected.endDate===baseline.endDate)setBaseline(baseline)
        else if(expected.startDate===baselineIssue?.startDate&&expected.endDate===baselineIssue.endDate&&
          baselineIssue.verification!=='verified'&&Object.hasOwn(evidence,baselineIssue.verification)){
          const reason=evidence[baselineIssue.verification as keyof typeof evidence]
          setWeekIssue('前 7 天（'+expected.startDate+' 至 '+expected.endDate+'）'+reason+'，暂不计算周环比。')
        }
      }
      setOpened(key=>current.some(w=>w.verification==='verified'&&w.analysisKey===key)?key:undefined)
      if(!controller.signal.aborted)setStatus(typeof status==='string'&&Object.hasOwn(messages,status)?status as keyof typeof messages:'error')
    }).catch(()=>{if(!controller.signal.aborted){setWindows([]);setOpened(undefined);setStatus('error')}})
    .finally(()=>clearTimeout(timer))
    return ()=>{clearTimeout(timer);controller.abort()}
  },[accountId,nonce])
  const monitoring=status==='running'||(status==='configured'&&!!poll&&
    ['queued','processing','throttled','pending'].includes(poll.state))
  const intervalMs=monitoring?60000:['configured','waiting','error','timeout'].includes(status??'')?300000:0
  useEffect(()=>{
    if(!intervalMs)return
    // 仅重新读取 ERP 的归档状态，不触发平台请求或执行调度。
    const check=()=>{
      if(document.visibilityState==='visible')refresh(n=>n+1)
    }
    const timer=window.setTimeout(check,intervalMs)
    document.addEventListener('visibilitychange',check)
    return ()=>{
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange',check)
    }
  },[intervalMs,nonce])
  if(!status)return null
  return <div className="flex flex-wrap items-center gap-2 rounded-md border px-4 py-3 text-sm">
    <strong>搜索词自动归档</strong><span role="status">{host&&status==='configured'?'已核对调度配置。':messages[status]}</span>
    <button className="ml-auto text-primary underline" onClick={()=>refresh(n=>n+1)}>刷新调度状态</button>
    {!!days.length&&<div className="grid w-full gap-2 sm:grid-cols-2" aria-label="单日报表调度">
      {days.map(d=><div key={d.window} className="rounded border p-2">
        <strong>美西{d.window==='today'?'今天':'昨天'} · {d.day}</strong>
        <p>{d.run?runLabels[d.run.state]+' · '+new Date(d.run.at).toLocaleString('zh-CN'):'尚未收到该日期的调度回执'}</p>
        {d.run?.state==='empty'&&<p>本次调度未返回明细，请核对同日归档，勿按零花费处理。</p>}
      </div>)}
    </div>}
    {host&&<p className="w-full">七日归因 · 宿主机上次运行 · {new Date(host.at).toLocaleString('zh-CN')} · {runLabels[host.state]}</p>}
    {intervalMs===300000&&<p className="w-full text-muted-foreground">页面可见时每 5 分钟核对一次 ERP 调度状态。</p>}
    {monitoring&&<p className="w-full text-muted-foreground">本页可见时每分钟更新归档状态。刷新不会重新提交广告报告。</p>}
    {poll&&<p className="w-full text-amber-700">
      {poll.state==='conflict'&&poll.startDate&&poll.endDate&&<>美西 {poll.startDate} 至 {poll.endDate} · </>}
      {pollLabels[poll.state]}{poll.window==='previous'?' · 优先续查上一期':poll.window==='current'?' · 续查本期':''}
      {(poll.window||poll.state==='review'&&poll.retryAt)&&(poll.retryAt?' · 最早可重试 '+new Date(poll.retryAt).toLocaleString('zh-CN'):' · 等待下一轮调度')}
    </p>}
    {poll?.state==='conflict'&&<p className="w-full">请保留原任务、轮询记录及完成凭证，交由维护人员核对。请勿重复提交该期间报告或据此调整投放。</p>}
    {poll?.state==='review'&&<p className="w-full">
      原任务期间（美西）{poll.startDate} 至 {poll.endDate}。请由维护人员核对原任务后续查，重新读取最新窗口无法补齐该期间。
    </p>}
    {poll?.state==='invalid'&&<p>请联系维护人员核对调度断点，保留原记录以便排查。</p>}
    {status!=='checking'&&windows.some(w=>['different','unverified','invalid-receipt','invalid-empty','missing'].includes(w.verification))&&
      <p className="w-full">存在未通过核验的归档，请勿据此调价。请先核对广告账户绑定、报告期间与导入凭证，保留原记录。<a href="#term-history" className="underline">核对历史报告与版本</a></p>}
    {windows.length>0&&<div hidden={status==='checking'} className="w-full space-y-1">
      {windows.map((w,i)=><div key={w.analysisKey??w.endDate} className={['verified','empty'].includes(w.verification)?'':'text-amber-700'}>
        {i?'上一期':'本期'} · {w.startDate} 至 {w.endDate} · {evidence[w.verification]??'待核验'}
        {w.verification==='verified'&&w.metrics&&<span className="block font-medium tabular-nums">
          {w.metrics.terms} 个搜索词 · 点击 {w.metrics.clicks} · 花费 ${termMoney(w.metrics.spend)} · 7 天订单 {w.metrics.orders??'—'} · 7 天销售额 ${termMoney(w.metrics.sales)} · ACoS {w.metrics.acos===null?'—':w.metrics.acos.toFixed(1)+'%'}
        </span>}
        {w.completedAt&&' · 回执时间 '+new Date(w.completedAt).toLocaleString('zh-CN')}
        {w.verification==='verified'&&w.analysisKey&&<>
          <button type="button" className="ml-3 text-blue-700 underline" aria-expanded={opened===w.analysisKey}
            onClick={()=>setOpened(opened===w.analysisKey?undefined:w.analysisKey)}>
            {opened===w.analysisKey?'收起':'分析'}{i?'上一期':'本期'}搜索词
          </button>
          {opened===w.analysisKey&&<WindowTerms accountVersion={accountVersion} invalidateReport={invalidateReport} key={opened} accountId={accountId} analysisKey={w.analysisKey} period={w}/>}
        </>}
      </div>)}
      <p className="text-muted-foreground">报表按美西日期，回执时间按本地显示。本期和上一期滚动窗口重叠 6 天，请勿累加或当作周环比。</p>
      {weekIssue&&<p className="text-muted-foreground">{weekIssue}缺失或空报告不按零花费计算。</p>}
      {baseline&&windows[0]?.metrics&&<WeekChange accountVersion={accountVersion} invalidateReport={invalidateReport} checking={status==='checking'} key={baseline.analysisKey} accountId={accountId} baseline={baseline} current={windows[0].metrics}/>}
    </div>}
    {['checking','disabled','missing','invalid','token','waiting','configured','running'].includes(status)&&
      <div className="w-full" hidden={status==='checking'}>
        <ReportGrantPanel accountId={accountId} onDecision={()=>refresh(n=>n+1)}/>
      </div>}
  </div>
}

function WindowTerms({accountId,accountVersion,analysisKey,period,invalidateReport}:{accountVersion?:string;invalidateReport:(code:number)=>void;accountId:string;analysisKey:string;period:{startDate:string;endDate:string}}){
  const query=useQuery({
    queryKey:['ads-window',accountId,accountVersion,analysisKey],retry:false,gcTime:0,
    queryFn:async({signal})=>{
      const deadline=new AbortController()
      const timer=setTimeout(()=>deadline.abort(),30000)
      try{
        const response=await fetch('/api/v1/ads/report-grants?'+new URLSearchParams({statusFor:accountId,openWindow:analysisKey}),
          {signal:AbortSignal.any([signal,deadline.signal]),cache:'no-store'})
        const data=response.ok?await response.json():null
        if(signal.aborted||deadline.signal.aborted)throw Error()
        if([401,403,404,409].includes(response.status)||data?.status){
          invalidateReport(data?.status==='invalid'?409:response.status)
          throw Error()
        }
        if(typeof data?.reportId!=='string'||!data.reportId.trim())throw Error()
        return String(data.reportId)
      }catch{
        throw Error(deadline.signal.aborted?'核对归档版本超时':'无法核验该期归档，请核对授权')
      }finally{clearTimeout(timer)}
    }
  })
  if(query.isError)return <p>{query.error.message}。<button type="button" className="underline" disabled={query.isFetching}
    onClick={()=>query.refetch()}>重新核对该期归档</button></p>
  if(!query.data)return <p>正在核对归档版本…</p>
  return <div hidden={query.isFetching} className="mt-2 min-w-0 overflow-x-auto text-sm">
    <Results invalidateReport={invalidateReport} accountId={accountId} reportId={query.data} accountVersion={accountVersion} windowKey={analysisKey} period={period}/>
  </div>
}

function WeekChange({accountId,accountVersion,baseline,current,checking,invalidateReport}:{accountVersion?:string;invalidateReport:(code:number)=>void;checking:boolean;accountId:string;baseline:Week;current:Metrics}){
  const [expanded,expand]=useState(false)
  const pending=useRef<AbortController|null>(null)
  const [exportState,setExportState]=useState<'idle'|'busy'|'failed'|'timeout'>('idle')
  const [movers,setMovers]=useState<{term:string;from:number;to:number;change:number;salesFrom:number;salesTo:number;trend:string;review:boolean}[]>()
  function cancelExport(){
    setMovers(undefined)
    pending.current?.abort()
    pending.current=null
    setExportState('idle')
  }
  useEffect(()=>{
    const hide=()=>{if(document.hidden)cancelExport()}
    document.addEventListener('visibilitychange',hide)
    return ()=>{document.removeEventListener('visibilitychange',hide);pending.current?.abort()}
  },[])
  useEffect(()=>{if(checking)cancelExport()},[checking])
  async function download(detail:boolean|'movers'=false){
    if(checking||!baseline.analysisKey||pending.current)return
    const controller=new AbortController()
    pending.current=controller
    setExportState('busy')
    const timer=setTimeout(()=>{
      if(pending.current!==controller||controller.signal.aborted)return
      pending.current=null
      controller.abort()
      setExportState('timeout')
    },30000)
    controller.signal.addEventListener('abort',()=>clearTimeout(timer),{once:true})
    try{
      const query=new URLSearchParams({statusFor:accountId,exportWeek:baseline.analysisKey})
      if(detail)query.set('breakdown',detail===true?'term':'movers')
      setMovers(undefined)
      const response=await fetch('/api/v1/ads/report-grants?'+query,{cache:'no-store',signal:controller.signal})
      if(controller.signal.aborted||document.hidden)return
      if([401,403,404,409].includes(response.status)){
        invalidateReport(response.status)
        return
      }
      if(response.headers.get('content-type')?.includes('application/json')){
        const data=await response.json()
        if(controller.signal.aborted||document.hidden)return
        if(response.ok&&data?.status){
          invalidateReport(data.status==='invalid'?409:403)
          return
        }
        if(detail!=='movers'||!response.ok||!Array.isArray(data.movers))throw Error()
        setMovers(data.movers)
        setExportState('idle')
        return
      }
      if(detail==='movers')throw Error()
      if(!response.ok||!response.headers.get('content-type')?.startsWith('text/csv'))throw Error()
      const blob=await response.blob()
      if(controller.signal.aborted||document.hidden)return
      const link=document.createElement('a')
      link.download=(detail?'美国站逐词周对比':'美国站搜索词周对比')+'-前期截至'+baseline.endDate+'.csv'
      link.href=URL.createObjectURL(blob)
      link.click()
      window.setTimeout(()=>URL.revokeObjectURL(link.href),1000)
      setExportState('idle')
    }catch{
      if(!controller.signal.aborted)setExportState('failed')
    }finally{
      clearTimeout(timer)
      if(pending.current===controller)pending.current=null
    }
  }
  const prior=baseline.metrics
  const money=(n:number)=>'$'+(Math.round(n*1e6)%10000===0?termMoney(n):n.toFixed(6).replace(/0+$/,''))
  const delta=(a:number,b:number)=>money((Math.round(a*1e6)-Math.round(b*1e6))/1e6)
  return <details onToggle={e=>{if(!e.currentTarget.open){expand(false);cancelExport()}}}>
    <summary className="cursor-pointer">与前 7 天对比（{baseline.startDate} 至 {baseline.endDate}，无重叠）</summary>
    <table className="w-full text-right tabular-nums">
      <thead><tr><th>指标</th><th>前 7 天</th><th>本期</th><th>本期减前期</th></tr></thead>
      <tbody>{([['spend','花费'],['sales','7 天销售额'],['clicks','点击'],['orders','7 天订单'],['acos','ACoS']] as const).map(([key,label])=>{
        const from=prior[key],to=current[key]
        const cash=key==='spend'||key==='sales'
        const format=(n:number|null)=>n===null?'—':cash?money(n):key==='acos'?n.toFixed(2)+'%':n
        return <tr key={key}><th>{label}</th><td>{format(from)}</td><td>{format(to)}</td>
          <td>{from===null||to===null?'—':cash?delta(to,from):key==='acos'?(to-from).toFixed(2)+' 个百分点':to-from}</td></tr>
      })}</tbody>
    </table>
    {baseline.analysisKey&&<>
      <button type="button" className="mr-4 text-blue-700 underline disabled:opacity-50" disabled={exportState==='busy'} onClick={()=>download()}>
        {exportState==='busy'?'核对两期归档中…':'导出两期汇总 CSV'}
      </button>
      <button type="button" className="mr-4 text-blue-700 underline disabled:opacity-50" disabled={exportState==='busy'} onClick={()=>download(true)}>导出逐词周对比 CSV</button>
      <button type="button" className="text-blue-700 underline" disabled={checking||exportState==='busy'} onClick={()=>download('movers')}>查看花费增减前五名</button>
      {movers&&(movers.length?<div className="max-w-full overflow-x-auto"><table className="w-full text-right tabular-nums">
        <thead><tr><th className="text-left">两期共有搜索词</th><th>前期花费</th><th>本期花费</th><th>变化</th><th>7 天归因销售额（前期 → 本期）</th><th>投放效率</th></tr></thead>
        <tbody>{movers.map(m=><tr key={m.term}><th className="break-all text-left">{m.term}</th>
          <td>{money(m.from)}</td><td>{money(m.to)}</td><td>{m.change>0?'增加':'减少'} {money(Math.abs(m.change))}</td>
          <td>{money(m.salesFrom)} → {money(m.salesTo)}</td>
          <td>{m.trend}{m.review&&<strong className="block text-amber-800">复核：花费增加，销售未增</strong>}</td></tr>)}</tbody>
      </table><p>归因销售额可能随数据回补变化。复核提示仅覆盖榜内词，不代表利润变化。</p></div>:<p>两期共有搜索词中没有花费变化。</p>)}
      <p className="text-muted-foreground">按账户汇总同名词。仅在一期出现时，另一期及差额留空。</p>
      {exportState==='timeout'&&<p role="alert">周对比请求超时，未生成结果。可重新核对这两期归档。</p>}
      {exportState==='failed'&&<p role="alert">未能核验两期报告或导出权限，请刷新调度状态后重试。</p>}
      <button type="button" className="text-blue-700 underline" aria-expanded={expanded} onClick={()=>expand(!expanded)}>
        {expanded?'收起':'分析'}前 7 天搜索词
      </button>
      {expanded&&<WindowTerms accountVersion={accountVersion} invalidateReport={invalidateReport} accountId={accountId} analysisKey={baseline.analysisKey} period={baseline}/>}
    </>}
  </details>
}

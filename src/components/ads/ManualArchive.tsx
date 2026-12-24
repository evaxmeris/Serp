'use client'

import Link from 'next/link'
import {useQuery,useQueryClient} from '@tanstack/react-query'
import {useState,useRef,useEffect} from 'react'

const rights={scoped:'账户查看',orders:'订单',stock:'库存',finance:'订单利润',compareStock:'利润与库存联查'} as const
type Capability=keyof typeof rights
function AccountRights({values}:{values:unknown}){
  const keys=Object.keys(rights) as Capability[]
  const checks=values as Record<Capability,boolean>
  if(!checks||keys.some(k=>typeof checks[k]!=='boolean'))return <p>当前登录权限待核实。</p>
  return <div>
    <p>当前登录人的同角色权限</p>
    <ul className="flex flex-wrap gap-3">{keys.map(k=><li key={k}>{rights[k]} · {checks[k]?'已具备':'未具备'}</li>)}</ul>
    <p className="text-xs text-muted-foreground">订单利润要求同一角色具备账户查看、订单和财报权限，联查还需该角色具备库存权限。</p>
  </div>
}

export function ManualArchive({accountId,version,openReport}:{accountId:string;version:string;openReport:(id:string)=>void}){
  const cache=useQueryClient()
  const [resumed,setResumed]=useState('')
  const [lookup,lookupPeriod]=useState({endDate:'',revision:0,reportVersion:'',receipt:''})
  const readback=useQuery<{capabilities?:unknown;accountScope?:string;peer:boolean;message:string;retryAt:number;pendingEnd?:string;continueKey?:string;receiptVersion?:string;resumeKey?:string;busy:boolean;issue?:string;reportVersion?:string}>({
    refetchInterval:query=>query.state.error?false:query.state.data?.busy?10000:query.state.data?.peer?60000:false,
    queryKey:['ads-manual-archive',accountId,version,lookup],retry:false,gcTime:0,refetchOnWindowFocus:'always',
    queryFn:async({signal})=>{
      const res=await fetch('/api/v1/ads/reports/archive?'+new URLSearchParams({accountId,version,...(lookup.endDate?{endDate:lookup.endDate}:{})}),{cache:'no-store',signal,headers:lookup.receipt?{'x-archive-receipt':lookup.receipt}:undefined})
      const data=await res.json()
      if(!res.ok||typeof data.message!=='string')throw Error()
      const keys=[data.continueKey,data.resumeKey].filter(k=>k!==undefined)
      if(keys.length>1||keys.some(k=>typeof k!=='string'||!/^([a-f0-9]{64})$/.test(k))||
        (data.endDate!==undefined&&!data.busy&&!keys.length))throw Error()
      return {capabilities:data.capabilities,accountScope:data.accountScope,peer:data.peer===true,continueKey:data.continueKey,receiptVersion:lookup.receipt&&!data.issue&&typeof data.receiptVersion==='string'&&/^sp_[a-f0-9]{64}$/.test(data.receiptVersion)?data.receiptVersion:undefined,resumeKey:data.resumeKey,message:data.message,issue:data.issue,reportVersion:!data.issue&&typeof data.reportVersion==='string'&&/^sp_[a-f0-9]{64}$/.test(data.reportVersion)?data.reportVersion:undefined,busy:data.busy===true,retryAt:data.retrySeconds>0?Date.now()+data.retrySeconds*1000:0,pendingEnd:typeof data.endDate==='string'?data.endDate:undefined}
    }
  })
  const [message,show]=useState('')
  const [busy,setBusy]=useState(false)
  const [until,setUntil]=useState(0)
  useEffect(()=>{
    const deadline=readback.data?.retryAt
    if(deadline&&deadline>Date.now())setUntil(old=>Math.max(old,deadline))
  },[readback.data?.retryAt])
  const pending=useRef<AbortController|null>(null)
  useEffect(()=>()=>pending.current?.abort(),[])
  useEffect(()=>{
    if(!until)return
    let timer:ReturnType<typeof setTimeout>
    function schedule(){
      const remaining=until-Date.now()
      if(remaining<=0)setUntil(0)
      else timer=setTimeout(schedule,Math.min(remaining,2147483647))
    }
    schedule()
    return ()=>clearTimeout(timer)
  },[until])
  const resumeKey=readback.isSuccess?readback.data.resumeKey:undefined
  const continueKey=readback.isSuccess?readback.data.continueKey:undefined
  const canSubmit=readback.isSuccess&&!readback.isFetching&&!readback.data.busy&&!readback.data.peer&&
    !readback.data.issue&&(!(lookup.endDate||lookup.receipt)||!!continueKey||!!resumeKey)
  const samePeriod=readback.isSuccess&&!!readback.data.reportVersion&&!!(resumeKey||continueKey)
  const submittedVersion=lookup.reportVersion||(readback.isSuccess?readback.data.receiptVersion:undefined)
  const [confirmKey,askFollow]=useState('')
  useEffect(()=>{askFollow('')},[continueKey,busy,accountId,version])
  const [following,follow]=useState<{key:string;deadline:number}|null>(null)
  useEffect(()=>{
    if(!following||busy||readback.isFetching)return
    const left=following.deadline-Date.now()
    if(left<=0||continueKey!==following.key||resumeKey||!canSubmit){
      follow(null)
      return
    }
    const wait=Math.max(until,readback.data?.retryAt??0)-Date.now()
    const timer=setTimeout(()=>{
      if(Date.now()>=following.deadline)follow(null)
      else if(!until&&wait<=0)void archive(true)
    },Math.min(left,Math.max(0,wait)))
    return ()=>clearTimeout(timer)
  },[following,busy,until,continueKey,resumeKey,readback.data,readback.isFetching,canSubmit])
  async function archive(automatic=false,inspection?:string){
    if(!canSubmit)return
    if(automatic&&(!continueKey||following?.key!==continueKey||resumeKey))return
    const known=!lookup.endDate&&readback.isSuccess&&!readback.isFetching?readback.data:null
    const warning=known?.reportVersion?'该期间已有已核验归档。仅在核对平台修订时重新申请。':''
    const prompt=(known?known.message+'。':'')+warning+'读取美国站归因复盘报告，预留 7 天归因期，不包含今天或昨天。查看最新数据请取消并选择单日监控。不会修改投放。'
    if(readback.data?.peer||pending.current||until||!automatic&&!confirm(resumeKey||continueKey?(inspection||readback.data?.message)+(samePeriod?'。同期已有核验通过的归档，本次比对明细，相同版本不重复导入。':'。')+'仅续查原任务，生成成功时归档，平台确认失败或找不到报告时结束原任务。不申请新报告，不修改投放。':prompt))return
    const controller=new AbortController()
    pending.current=controller
    let reportVersion=''
    setResumed('')
    let endDate=readback.isSuccess?readback.data.pendingEnd??'':''
    setBusy(true)
    show('')
    try{
      const res=await fetch('/api/v1/ads/reports/archive',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({accountId,version,confirm:true,resumeKey,continueKey}),signal:AbortSignal.any([controller.signal,AbortSignal.timeout(90000)])})
      const result=await res.json()
      if(controller.signal.aborted)return
      if(typeof result.message!=='string')throw Error()
      if(res.ok&&typeof result.endDate==='string')endDate=result.endDate
      if(automatic&&(res.status!==202||!Number.isSafeInteger(result.retrySeconds)||result.retrySeconds<1))follow(null)
      if(res.status===202)setUntil(Date.now()+1000*Math.max(1,result.retrySeconds||60))
      if(res.status===200){
        reportVersion=typeof result.reportVersion==='string'&&/^sp_[a-f0-9]{64}$/.test(result.reportVersion)?result.reportVersion:''
        if(resumeKey)setResumed(reportVersion)
        // 只刷新当前账户的新报告提示和空列表，保留运营正在复核的报告。
        void cache.invalidateQueries({predicate:q=>{
          const [name,key]=q.queryKey
          if(name!=='ads-reports'||typeof key!=='string')return false
          const params=new URLSearchParams(key)
          const data=q.state.data as {items?:unknown[]}|undefined
          return params.get('accountId')===accountId&&params.get('reportType')==='SEARCH_TERM'&&
            (params.get('limit')==='1'||data?.items?.length===0)
        }})
      }
      show(result.message)
    }catch{
      if(automatic)follow(null)
      if(!controller.signal.aborted)show('未收到结果，请先核对归档列表。未自动重新提交。')
    }finally{
      pending.current=null
      if(!controller.signal.aborted)lookupPeriod(old=>({receipt:resumeKey&&!reportVersion?resumeKey:'',endDate:resumeKey?'':endDate,reportVersion:resumeKey?'':reportVersion,revision:old.revision+1}))
      setBusy(false)
    }
  }
  return <section className="flex flex-wrap items-center gap-3 rounded-md border p-3 text-sm">
    <button type="button" className="rounded-md bg-primary px-3 py-2 text-primary-foreground disabled:opacity-50" disabled={!canSubmit||!!following||busy||!!until} onClick={()=>void archive()}>
      {readback.data?.peer?'同期已有申请，等待核对':busy?'正在核对归档…':until?'请等待至 '+new Date(until).toLocaleString('zh-CN'):resumeKey?'续查历史搜索词报告':continueKey?'续查原任务并核对归档':'读取并归档美国站搜索词'}</button>
    <Link className="underline" href="/ads/sites#us-binding">核对美国站店铺绑定</Link>
    {!busy&&!readback.isFetching&&readback.isSuccess&&readback.data.accountScope&&
      <aside aria-label="运营账户权限核对" className="w-full space-y-1 rounded border p-3">
        <strong>运营账户权限核对</strong>
        {readback.data.accountScope==='blocked'?<p>请先在上方核对美国站店铺绑定，确认账户版本后刷新。</p>
          :readback.data.accountScope==='conflict'?<p>账户权限已停用或存在冲突，请管理员核对原权限记录，勿重复登记。</p>
          :readback.data.accountScope==='missing'?<p>此广告账户尚未登记到权限目录。请负责人确认店铺与授权范围后，由管理员登记账户。仅登记不会授予任何员工访问权。</p>
          :readback.data.accountScope==='present'?<p>账户已登记。请管理员在
            <Link href="/settings/roles" className="mx-1 underline">角色管理</Link>
            核对指定运营角色是否同时具备广告查看和此账户范围，按职责另查订单、库存权限。</p>
          :<p>账户范围待核实。</p>}
        {readback.data.accountScope==='present'&&<AccountRights values={readback.data.capabilities}/>}
        <p className="text-xs text-muted-foreground">归档成功不代表运营角色已获授权。权限不足时，缺少的订单和库存不能按零处理。</p>
      </aside>}
    <p className="w-full text-muted-foreground">此处归档美西前第 14 至第 8 天的搜索词，预留 7 天归因期。查看今天或昨天，请在“亚马逊在线报告”选择对应的单日窗口。</p>
    {following?<button className="underline" onClick={()=>follow(null)}>停止自动续查（已发出的请求仍会完成）</button>:
      continueKey&&!busy&&!readback.isFetching&&!readback.data?.issue&&!readback.data?.busy&&
      (confirmKey===continueKey?<div role="group" aria-label="确认续查" className="flex flex-wrap items-center gap-3 rounded border p-3">
        <span>{readback.data?.message}。本页最多自动续查 2 小时，仅归档当前原任务，不申请新报告，不修改投放。</span>
        <button type="button" className="rounded bg-primary px-3 py-2 text-primary-foreground" onClick={()=>{askFollow('');follow({key:continueKey,deadline:Date.now()+7200000})}}>确认续查并归档原任务</button>
        <button type="button" className="underline" onClick={()=>askFollow('')}>取消续查</button>
      </div>:<button type="button" className="underline" onClick={()=>askFollow(continueKey)}>自动续查并归档本次报告</button>)}
    {!following&&!busy&&!until&&canSubmit&&(continueKey||resumeKey)&&
      <PlatformCheck samePeriod={samePeriod} key={accountId+version+(continueKey||resumeKey)} accountId={accountId} version={version} task={(continueKey||resumeKey)!} proceed={notice=>void archive(false,notice)}/>}
    {samePeriod&&!busy&&!readback.isFetching&&<p className="w-full rounded bg-muted p-2">同期已有核验通过的归档，可直接打开查看。原任务还未核对明细，续查后若版本相同将复用归档，若有修订则单独保存。</p>}
    {!following&&readback.isSuccess&&readback.data.pendingEnd&&!busy&&<p className="w-full">ERP 保留着本人的续查记录，亚马逊可能已生成报告。等待结束后点上方按钮查询平台最新状态。“仅核对归档”只检查 ERP 本地记录。</p>}
    <button type="button" disabled={busy||readback.isFetching} className="underline" onClick={()=>{show('');void readback.refetch()}}>仅核对归档</button>
    {(lookup.endDate||lookup.receipt)&&<button type="button" disabled={busy} className="underline" onClick={()=>{show('');lookupPeriod({endDate:'',reportVersion:'',revision:0,receipt:''})}}>查看当前任务</button>}
    <span className="w-full">{busy||readback.isFetching?'正在读取 ERP 归档状态…':readback.isError?'暂无法核对归档，请刷新账户或检查原任务。':readback.data?.message}</span>
    {!busy&&!readback.isFetching&&readback.isSuccess&&readback.data.issue&&
      <div role="alert" className="w-full rounded border border-amber-400 p-3">
        {readback.data.issue==='conflict'
          ?'同期存在空报告凭证和有明细的归档。请核对期间、报告版本及两次读取时间，不要将花费记为零。'
          :'请核对美国站店铺绑定、归档明细与导入凭证。核验通过前请勿据此调整投放。'}
        <a href="#term-history" className="ml-2 underline">查看搜索词历史</a>
      </div>}
    {!busy&&!readback.isFetching&&readback.isSuccess&&submittedVersion&&readback.data.reportVersion&&
      <span className="w-full">{submittedVersion===readback.data.reportVersion
        ?'已核对本次归档版本 '+submittedVersion.slice(0,15)
        :'本次归档版本 '+submittedVersion.slice(0,15)+' 与同期最近版本不同，请分别核对，不要合并计算。'}</span>}
    {!busy&&!readback.isFetching&&readback.isSuccess&&readback.data.reportVersion&&
      <div className="flex w-full flex-wrap gap-3">
        {submittedVersion&&submittedVersion!==readback.data.reportVersion&&
          <button type="button" className="underline" onClick={()=>openReport(submittedVersion)}>打开本次归档</button>}
        <button type="button" className="underline" onClick={()=>openReport(readback.data.reportVersion!)}>
          打开同期最近归档 · {readback.data.reportVersion.slice(0,15)}
        </button>
      </div>}
    {!busy&&readback.isSuccess&&!readback.isFetching&&!readback.data.issue&&resumed&&<button type="button" className="underline" onClick={()=>openReport(resumed)}>
      打开本次续查的历史归档 · {resumed.slice(0,15)}
    </button>}
    <span role="status">{!busy&&!readback.isFetching&&readback.isSuccess&&readback.data.receiptVersion
      ?'已通过原任务凭证核对续查结果，无需重复提交。'
      :message||'手动读取默认 7 天报告，优先续查未完成期间。同版本只保存一次。'}</span>
  </section>
}

function PlatformCheck({accountId,version,task,proceed,samePeriod}:{samePeriod:boolean;proceed:(notice:string)=>void;accountId:string;version:string;task:string}){
  const [checking,setChecking]=useState(false),[notice,show]=useState(''),[stage,setStage]=useState('')
  const pending=useRef<AbortController|null>(null)
  useEffect(()=>()=>pending.current?.abort(),[])
  const [retryAt,waitUntil]=useState(0)
  useEffect(()=>{
    if(!retryAt)return
    let timer:ReturnType<typeof setTimeout>
    const schedule=()=>{
      const ms=retryAt-Date.now()
      if(ms<=0)waitUntil(0)
      else timer=setTimeout(schedule,Math.min(ms,2147483647))
    }
    schedule()
    return ()=>clearTimeout(timer)
  },[retryAt])
  async function inspect(){
    if(pending.current||retryAt>Date.now())return
    const controller=new AbortController()
    pending.current=controller
    setChecking(true);show('');setStage('')
    try{
      const response=await fetch('/api/v1/ads/reports/archive',{method:'POST',cache:'no-store',
        headers:{'Content-Type':'application/json'},signal:AbortSignal.any([controller.signal,AbortSignal.timeout(95000)]),
        body:JSON.stringify({accountId,version,key:task,action:'inspect'})})
      const data=await response.json()
      if(typeof data.message!=='string')throw Error()
      if(controller.signal.aborted)return
      if(response.ok){setStage(data.platformState);waitUntil(Date.now()+60000)}
      if(response.status===429&&Number.isSafeInteger(data.retrySeconds)&&data.retrySeconds>0)
        waitUntil(Date.now()+1000*data.retrySeconds)
      if(!controller.signal.aborted)show(new Date().toLocaleString('zh-CN')+' · '+data.message+
        (response.status===429&&Number.isSafeInteger(data.retrySeconds)?' 等待 '+data.retrySeconds+' 秒。':''))
    }catch{
      if(!controller.signal.aborted)show('未收到平台核对结果，请稍后重试。')
    }finally{
      pending.current=null
      if(!controller.signal.aborted)setChecking(false)
    }
  }
  return <div className="w-full space-y-1">
    <button type="button" disabled={checking||!!retryAt} className="underline disabled:opacity-50" onClick={inspect}>{checking?'正在查询亚马逊…':'仅查亚马逊任务状态'}</button>
    {!!retryAt&&<span className="ml-2">下次可查状态时间 {new Date(retryAt).toLocaleString('zh-CN')}</span>}
    {notice&&<p role="status">{notice}</p>}
    {notice&&['COMPLETED','NOT_FOUND','FAILED'].includes(stage)&&
      <button type="button" className="rounded border px-3 py-1" onClick={()=>proceed(notice)}>
        {stage==='COMPLETED'?(samePeriod?'比对明细并完成续查':'核验并归档这份报告'):'复查原任务是否仍可用'}
      </button>}
  </div>
}

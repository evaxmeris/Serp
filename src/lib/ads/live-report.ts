import {parseReportRows} from './report-json'
import {gunzipSync} from 'node:zlib'
import {groupReference,AdsReadError,usSession,keywordIndex} from './live-read'
import {termInsights,reconcileTerms,termSources} from './term-insights'

export function pacificDay(now:Date,previous=false){
  const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Los_Angeles'}).format(now)
  const day=previous?new Date(Date.parse(today)-86400000).toISOString().slice(0,10):today
  return {startDate:day,endDate:day}
}

// 美站最近七个已预留完整七天归因期的日期。只申请商品推广搜索词报告。
export function reportWindow(now=new Date(),previous=false,recent=false){
  const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Los_Angeles'}).format(now)
  const ago=(n:number)=>new Date(Date.parse(day)-(n+Number(previous))*86400000).toISOString().slice(0,10)
  return recent?{startDate:ago(7),endDate:ago(1)}:{startDate:ago(14),endDate:ago(8)}
}
// 两端单独定位美西午夜，跨夏令时的七天可能为 167 或 169 小时。
export function orderWindow(now=new Date(),previous=false,recent=false){
  return pacificOrderWindow(reportWindow(now,previous,recent))
}
export function pacificOrderWindow(period:ReturnType<typeof reportWindow>){
  const calendar=new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Los_Angeles'})
  function midnight(day:string){
    const early=new Date(Date.parse(day)+7*3600000)
    return calendar.format(early)===day?early:new Date(early.getTime()+3600000)
  }
  const next=new Date(Date.parse(period.endDate)+86400000).toISOString().slice(0,10)
  return {period,orderedAt:{gte:midnight(period.startDate),lt:midnight(next)}}
}
// 浏览器只能续查当前或上一美西日的完整窗口，不接受自定义历史范围。
export function resumeWindow(input:unknown,now=new Date(),recent=false){
  const current=reportWindow(now,false,recent)
  if(input===undefined)return current
  const candidate=input as Partial<typeof current>|null
  const match=[current,reportWindow(now,true,recent)].find(w=>
    candidate?.startDate===w.startDate&&candidate?.endDate===w.endDate)
  if(!match)throw new AdsReadError('报告期间已过期或不匹配，请重新读取最新窗口')
  return match
}
const configuration={adProduct:'SPONSORED_PRODUCTS',groupBy:['searchTerm'],reportTypeId:'spSearchTerm',
  timeUnit:'SUMMARY',format:'GZIP_JSON',columns:['campaignId','adGroupId','campaignName','adGroupName','searchTerm','clicks','cost','sales7d','purchases7d','impressions']}
type Credentials=Parameters<typeof usSession>[0]
type Window=ReturnType<typeof reportWindow>
export const platformReportId=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

// 下载地址只取自验权后的平台响应。签名下载不携带 OAuth 头，不跟随跳转。
export async function downloadPart(link:string,request:typeof fetch){
  const url=new URL(link)
  if(url.protocol!=='https:'||url.port||url.username||url.password||
    !/^(?:[a-z0-9.-]+\.)?s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(url.hostname))
    throw new AdsReadError('报表下载域名不符')
  const res=await request(url,{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(30000)})
  if(!res.ok||!res.body)throw new AdsReadError('下载报表失败 '+res.status)
  const reader=res.body.getReader(),chunks:Uint8Array[]=[]
  let size=0
  for(;;){
    const {done,value}=await reader.read()
    if(done)break
    size+=value.length
    if(size>12*1024*1024){await reader.cancel();throw new AdsReadError('报告超过下载上限')}
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}
async function download(link:string,request:typeof fetch){
  const raw=gunzipSync(await downloadPart(link,request),{maxOutputLength:48*1024*1024}).toString()
  return summarizeSearchRows(parseReportRows(raw))
}
export function summarizeSearchRows(rows:any[]){
  if(!Array.isArray(rows))throw new AdsReadError('报表格式异常')
  const data=termInsights(rows.map(r=>({customerSearchTerm:r.searchTerm,clicks:r.clicks,spend:r.cost,attributedSales7d:r.sales7d,orders:r.purchases7d,impressions:r.impressions})))
  if(data.excluded)throw new AdsReadError('报告存在不完整明细，请核对来源')
  // 直接从原始行独立累加，再与分词汇总核对，防止合并时漏行或重复。
  const summary={clicks:0,spend:0,sales:0,orders:0,impressions:0}
  for(const row of rows){
    if(!Number.isSafeInteger(row.impressions)||!Number.isSafeInteger(row.purchases7d))
      throw new AdsReadError('报表缺少有效曝光量或七天订单量')
    summary.orders+=Number(row.purchases7d)
    summary.impressions+=Number(row.impressions)
    summary.clicks+=Number(row.clicks)
    summary.spend+=Math.round(Number(row.cost)*1e6)
    summary.sales+=Math.round(Number(row.sales7d)*1e6)
  }
  const issues=rows.length?reconcileTerms(data,rows.length,{
    orders:summary.orders,impressions:summary.impressions,clicks:summary.clicks,spend:summary.spend/1e6,sales:summary.sales/1e6
  }):[]
  if(issues.length)throw new AdsReadError('搜索词明细核对失败：'+issues.join('、'))
  const sources=termSources(rows)
  if(sources.length&&reconcileTerms({excluded:0,items:sources.flatMap(s=>s.items)},rows.length,{
    orders:summary.orders,impressions:summary.impressions,clicks:summary.clicks,spend:summary.spend/1e6,sales:summary.sales/1e6
  }).length)throw new AdsReadError('广告组与报告汇总不符')
  return {items:data.items,sources,rowCount:rows.length,rows,
    version:null as string|null,configurationComplete:false,checked:[] as string[]}
}
type Done=Awaited<ReturnType<typeof download>>
type Job={downloadedAt?:number;createdAt?:number;state?:'queued'|'processing'|'throttled';id?:string;next:number;result?:Done;running?:Promise<void>}
const jobs=new Map<string,Job>()
// 只合并同一进程内并发的新建请求。各自登录、保存断点和下载，不共享报表内容或签名地址。
type Creation=Pick<Job,'id'|'createdAt'|'state'|'next'>
// Next 开发模式可在同一运行环境中多次加载路由模块。仅共享申请中的任务号和等待信息。
const creationKey=Symbol.for('trade-erp.ads.sp-search.creating.v1')
const runtime=globalThis as typeof globalThis&{[creationKey]?:Map<string,Promise<Creation|null>>}
const creating=runtime[creationKey]??=new Map<string,Promise<Creation|null>>()
export async function readSearchReport(c:Credentials,request:typeof fetch=fetch,period:Window=reportWindow(),
  archive?:(reportId:string,rows:unknown[])=>Promise<void>,
  checkpoint?:{accountId?:string;accountVersion?:string;scope:string;singleUse?:boolean;resumeId?:string;save:(id:string)=>Promise<void>;clear:()=>Promise<void>},
  version?:{accountId:string;accountVersion?:string;compute:(rows:unknown[])=>string}){
  if(checkpoint?.resumeId&&!platformReportId.test(checkpoint.resumeId))throw new AdsReadError('无效报表断点')
  const session=await usSession(c,request)
  const {headers,base}=session
  const key=JSON.stringify([c.clientId,c.externalId,period.startDate,period.endDate,!!archive,checkpoint?.scope,checkpoint?.accountId,checkpoint?.accountVersion,version?.accountId,version?.accountVersion])
  for(const [k,j] of jobs)if(!j.running&&j.next<Date.now()-3600000)jobs.delete(k)
  const cached=checkpoint?.singleUse?undefined:jobs.get(key)
  // 另一进程可替换持久化断点，不能将旧任务的下载结果交给新任务。
  if(cached&&checkpoint?.resumeId&&cached.id!==checkpoint.resumeId){
    if(cached.running)throw new AdsReadError('报表任务正在切换，请重试')
    jobs.delete(key)
  }
  const job:Job=(checkpoint?.singleUse?undefined:jobs.get(key))??{next:0,id:checkpoint?.resumeId}
  // 已有数据库独占认领的任务不在进程中缓存原始下载。
  if(!checkpoint?.singleUse)jobs.set(key,job)
  async function run(){
    const poll=!!job.id
    const res=await request(base+'/reporting/reports'+(poll?'/'+job.id:''),{
      method:poll?'GET':'POST',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(30000),
      headers:{...headers,'Amazon-Advertising-API-Scope':c.externalId,
        ...(!poll?{'Content-Type':'application/vnd.createasyncreportrequest.v3+json'}:{})},
      body:poll?undefined:JSON.stringify({...period,name:`Trade ERP US SP Search Term ${period.startDate} to ${period.endDate}`,configuration})})
    if(res.status===429){
      const hint=res.headers.get('retry-after')?.trim()??''
      const now=Date.now()
      const wait=/^\d+$/.test(hint)?Number(hint)*1000:Date.parse(hint)-now
      job.state='throttled'
      // 无法表示的头值不得污染后续数据库断点；有效的长等待仍按平台要求保留。
      const valid=Number.isFinite(new Date(now+wait+1000).getTime())&&wait>0
      job.next=now+Math.max(60000,valid?wait:0)
      return
    }
    if(poll&&res.status===404){job.id=undefined;job.createdAt=undefined;await checkpoint?.clear();throw new AdsReadError('平台报告已过期，请重试')}
    if(!res.ok&&res.status!==425)throw new AdsReadError('报表接口返回 '+res.status)
    const info=await res.json()
    // 即使平台还在排队，明确冲突的范围也不能成为下一轮的断点。
    const config=info.configuration
    if((config?.adProduct!==undefined&&config.adProduct!==configuration.adProduct)||
       (config?.format!==undefined&&config.format!==configuration.format)||
       (config?.groupBy!==undefined&&(!Array.isArray(config.groupBy)||config.groupBy.length!==1||config.groupBy[0]!==configuration.groupBy[0]))||
       (config?.columns!==undefined&&(!Array.isArray(config.columns)||
         configuration.columns.some(column=>!config.columns.includes(column))))||
       (config?.filters!=null&&(!Array.isArray(config.filters)||config.filters.length!==0))||
       (info.startDate!==undefined&&info.startDate!==period.startDate)||
       (info.endDate!==undefined&&info.endDate!==period.endDate)||
       (info.configuration?.reportTypeId!==undefined&&info.configuration.reportTypeId!=='spSearchTerm')||
       (info.configuration?.timeUnit!==undefined&&info.configuration.timeUnit!=='SUMMARY'))
      throw new AdsReadError('报表类型或日期不匹配')
    if(res.status===425){
      const ids=typeof info.detail==='string'?info.detail.match(/(?<![a-z0-9_-])[a-f0-9-]{36}(?![a-z0-9_-])/ig):null
      const prior=ids?.[0]
      if(poll||!prior||!platformReportId.test(prior)||ids?.length!==1||(info.reportId!==undefined&&info.reportId!==prior))throw new AdsReadError('重复请求未返回有效报告编号')
      job.id=prior
      return
    }
    if(typeof info.reportId!=='string'||!platformReportId.test(info.reportId)||job.id&&job.id!==info.reportId)throw new AdsReadError('报告编号不匹配')
    job.id=info.reportId
    const submitted=typeof info.createdAt==='string'?Date.parse(info.createdAt):NaN
    if(Number.isFinite(submitted)&&submitted>0&&submitted<=Date.now())job.createdAt=submitted
    if(info.status==='FAILED'){job.id=undefined;job.createdAt=undefined;await checkpoint?.clear();throw new AdsReadError('平台生成报告失败，请重试')}
    if(['PENDING','PROCESSING'].includes(info.status)){job.state=info.status==='PROCESSING'?'processing':'queued';return}
    if(info.status!=='COMPLETED'||info.startDate!==period.startDate||info.endDate!==period.endDate||
      info.configuration?.reportTypeId!=='spSearchTerm'||info.configuration?.timeUnit!=='SUMMARY')throw new AdsReadError('报表类型或日期不匹配')
    const downloaded=await download(info.url,request)
    if(!archive&&downloaded.sources.length){
      await attachKeywordState(downloaded,session,c.externalId,request)
    }
    if(version&&downloaded.rows.length){
      try{downloaded.version=version.compute(downloaded.rows)}catch{downloaded.version=null}
    }
    // 只读看板不保留原始行和投放编号。
    job.result=archive?downloaded:{...downloaded,rows:[]}
    job.downloadedAt=Date.now()
    job.next=job.downloadedAt+900000
  }
  async function start(){
    const owner=version??checkpoint
    if(job.id||!owner?.accountId||!owner.accountVersion)return run()
    const identity=JSON.stringify([owner.accountId,owner.accountVersion,c.clientId,c.externalId,period.startDate,period.endDate,configuration])
    const pending=creating.get(identity)
    if(pending){
      const shared=await pending
      if(!shared)throw new AdsReadError('并发申请未完成，请重试')
      Object.assign(job,shared)
      return
    }
    let finish!:(value:Creation|null)=>void
    creating.set(identity,new Promise(resolve=>{finish=resolve}))
    let accepted:Creation|null=null
    try{
      await run()
      accepted=job.id||job.state==='throttled'?{id:job.id,createdAt:job.createdAt,state:job.state,
        next:job.result?Date.now():job.next}:null
    }finally{
      creating.delete(identity)
      finish(accepted)
    }
  }
  const due=Date.now()>=job.next
  const cachedResult=!!job.result&&!due
  if(!job.running&&due){
    job.next=Date.now()+15000
    job.result=undefined
    job.running=start().catch(error=>{
      // 错误不能在等待间隔内被错误显示为已排队。
      job.next=0
      job.state=undefined
      throw error
    }).finally(()=>{job.running=undefined})
  }
  await job.running
  // 所有等待者都核对自己的授权，断点只存平台任务号，不存签名链接。
  if(job.id&&!job.result&&checkpoint)await checkpoint.save(job.id)
  const result=job.result
  const platformReceipt=job.id?{reportSuffix:job.id.slice(-6),
    platformCreatedAt:job.createdAt===undefined?undefined:new Date(job.createdAt).toISOString()}:undefined
  if(!result||!job.id){
    const ageMinutes=job.createdAt===undefined?null:Math.max(0,Math.floor((Date.now()-job.createdAt)/60000))
    const retrySeconds=job.state==='throttled'?Math.max(60,Math.ceil((job.next-Date.now())/1000)):(ageMinutes??0)>=30?120:(ageMinutes??0)>=5?60:20
    return {...period,platformReceipt,status:'pending' as const,state:job.state??'queued',ageMinutes,retrySeconds}
  }
  // 只允许服务端归档函数访问原始行。页面仅收到脱离投放标识的汇总。
  if(archive)await archive(job.id,result.rows)
  return {...period,platformReceipt,status:'ready' as const,downloadedAt:new Date(job.downloadedAt!).toISOString(),cachedResult,version:result.version,items:result.items,sources:result.sources,configurationComplete:result.configurationComplete,checked:result.checked,rowCount:result.rowCount}
}

export async function attachKeywordState(downloaded:Done,session:Awaited<ReturnType<typeof usSession>>,profile:string,request:typeof fetch){
  const types=['keywords','negativeKeywords','campaignNegativeKeywords'] as const
  const labels=['关键词','广告组否定词','活动否定词']
  const lists=await Promise.all(types.map(type=>
    keywordIndex(session,profile,request,type).catch(()=>undefined)))
  downloaded.configurationComplete=lists.every(list=>list?.more===false)
  downloaded.checked=lists.map((list,i)=>labels[i]+(list?
    `读取 ${list.loaded} 条${list.more?'（未读完）':''}`:'读取失败'))
  const index=new Map<string,Set<string>>()
  for(const list of lists)for(const [key,values] of list?.index??[]){
    index.set(key,new Set([...(index.get(key)??[]),...values]))
  }
  downloaded.sources=termSources(downloaded.rows,index,(campaign,group)=>groupReference(profile,campaign,group))
}

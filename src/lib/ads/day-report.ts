import {createHash,randomUUID} from 'node:crypto'
import {mkdir,lstat,readFile,writeFile,rename,readdir,unlink} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {usSession,AdsReadError,promotedProducts} from './live-read'
import {attachKeywordState,downloadPart,summarizeSearchRows} from './live-report'
import {daySnapshot,dayScope,requestV1,parseDayCsv,usAdvertiser} from './report-v1'

// 同一应用与广告档案共用平台限流期限，跨日期与委托，不共享报告内容。
async function cursorDirectory(){
  const dir=join(tmpdir(),'trade-erp-v1-'+process.getuid!())
  await mkdir(dir,{recursive:true,mode:0o700})
  const info=await lstat(dir)
  if(!info.isDirectory()||info.uid!==process.getuid!()||(info.mode&0o077))throw Error('目录无效')
  return dir
}
// 每个截止时间单独占位，避免并发的短等待覆盖长等待。文件不含账户或报告正文。
async function cooldown(dir:string,bucket:string,now:number){
  const prefix='wait-'+bucket+'-'
  let until=0
  for(const name of await readdir(dir)){
    if(!name.startsWith(prefix))continue
    const value=name.slice(prefix.length)
    const deadline=Number(value)
    if(!/^\d+$/.test(value)||!Number.isFinite(new Date(deadline).getTime()))throw Error('限流记录异常')
    if(deadline<=now)await unlink(join(dir,name)).catch(e=>{if(e.code!=='ENOENT')throw e})
    else until=Math.max(until,deadline)
  }
  return until
}
class RateLimit extends Error{
  constructor(readonly until:number){super('V1 限流')}
}
function waiting(day:string,until:number){
  return {material:null,response:{startDate:day,endDate:day,status:'pending' as const,
    state:'throttled' as const,ageMinutes:null,platformReceipt:undefined,
    retrySeconds:Math.max(1,Math.ceil((until-Date.now())/1000))}}
}
const flights=new Map<string,Promise<Awaited<ReturnType<typeof run>>|ReturnType<typeof waiting>>>()
type Credentials=Parameters<typeof usSession>[0]
type Capture=(data:{report:string;day:string;digest:string;rows:ReturnType<typeof parseDayCsv>})=>Promise<void>
export async function dailyReport(c:Credentials,day:string,account:string,version:string,capture?:Capture,delegation?:string){
  const contentScope=dayScope(account,version,c.clientId,c.externalId,day)
  const key=delegation?createHash('sha256').update(JSON.stringify([contentScope,delegation])).digest('hex'):contentScope
  const bucket=createHash('sha256').update(JSON.stringify([c.clientId,c.externalId])).digest('hex')
  let job=flights.get(key)
  if(!job){
    job=cursorDirectory().then(async dir=>{
      const until=await cooldown(dir,bucket,Date.now())
      if(until)return waiting(day,until)
      try{return await run(c,day,key,contentScope,dir)}
      catch(error){
        if(!(error instanceof RateLimit))throw error
        await writeFile(join(dir,'wait-'+bucket+'-'+error.until),'',{flag:'wx',mode:0o600})
          .catch(e=>{if(e.code!=='EEXIST')throw e})
        return waiting(day,Math.max(error.until,await cooldown(dir,bucket,Date.now())))
      }
    }).finally(()=>flights.delete(key))
    flights.set(key,job)
  }
  // Only the platform read is shared. Each caller independently authorizes persistence.
  const {response,material}=await job
  if(capture&&material)await capture(structuredClone(material))
  return response
}
async function run(c:Credentials,day:string,key:string,contentScope:string,dir:string){
  const file=join(dir,key)
  const invalid=()=>new AdsReadError('报表断点无法核验，已停止申请。请管理员核对原任务编号和日期，避免重复创建。')
  const prior=await readFile(file,'utf8').catch(e=>{if(e.code!=='ENOENT')throw invalid()})
  let cursor:{id:string;advertiser:string;completed:number;digest?:string}|undefined
  if(prior!==undefined){
    try{cursor=JSON.parse(prior)}catch{throw invalid()}
    if(!cursor||typeof cursor.id!=='string'||!cursor.id.trim()||typeof cursor.advertiser!=='string'||
       !cursor.advertiser.trim()||!Number.isSafeInteger(cursor.completed)||cursor.completed<0||
       (cursor.digest!==undefined&&(typeof cursor.digest!=='string'||!/^[a-f0-9]{64}$/.test(cursor.digest))))throw invalid()
  }
  const session=await usSession(c,fetch)
  const {base,headers}=session
  async function post(path:string,body:object){
    const response=await fetch(base+'/adsApi/v1/'+path,{method:'POST',redirect:'error',cache:'no-store',
      headers:{...headers,'Amazon-Ads-ClientId':c.clientId,'Content-Type':'application/json',Accept:'application/json'},
      body:JSON.stringify(body),signal:AbortSignal.timeout(30000)})
    if(response.status===429){
      const hint=response.headers.get('retry-after')?.trim()??''
      const now=Date.now()
      const delay=/^\d+$/.test(hint)?Number(hint)*1000:Date.parse(hint)-now
      const valid=Number.isFinite(new Date(now+delay+1000).getTime())
      throw new RateLimit(now+Math.max(60000,valid?delay:0))
    }
    if(!response.ok)throw new AdsReadError('V1 报告接口返回 '+response.status)
    return response.json()
  }
  const page=await post('query/advertiserAccounts',{})
  const advertiser=usAdvertiser(page,c.externalId)
  if(cursor&&cursor.advertiser!==advertiser)throw new AdsReadError('报表断点与当前广告账户不符，请核对美国站账户绑定。')
  const fresh=cursor?.completed&&Date.now()-cursor.completed>=900000
  const item=await requestV1(post,page,c.externalId,day,fresh?undefined:cursor?.id)
  const save=async(completed:number,digest=cursor?.digest)=>{
    const temp=join(dir,randomUUID())
    await writeFile(temp,JSON.stringify({advertiser,id:item.reportId,completed,digest}),{mode:0o600,flag:'wx'})
    await rename(temp,file)
  }
  if(cursor?.id!==item.reportId)await save(0)
  const created=typeof item.creationDateTime==='string'&&/(Z|[+-]\d{2}:?\d{2})$/i.test(item.creationDateTime)
    ? Date.parse(item.creationDateTime):NaN
  const now=Date.now()
  const ageMinutes=created>0&&created<=now?Math.floor((now-created)/60000):null
  const meta={startDate:day,endDate:day,platformReceipt:{reportSuffix:item.reportId.slice(-6),
    platformCreatedAt:ageMinutes===null?undefined:item.creationDateTime}}
  if(item.status==='FAILED'){await save(1);throw new AdsReadError('V1 生成失败，请重试')}
  if(item.status!=='COMPLETED')return {material:null,response:{...meta,status:'pending' as const,state:item.status==='PROCESSING'?'processing' as const:'queued' as const,ageMinutes,retrySeconds:(ageMinutes??0)>=30?120:60}}
  if(!item.completedReportParts?.length||item.completedReportParts.length>16)throw new AdsReadError('V1 下载分片异常')
  const rows=[];let size=0
  const seen=new Set<string>()
  for(const part of item.completedReportParts){
    const url=new URL(part.url)
    if(seen.has(url.origin+url.pathname))throw Error('重复分片')
    seen.add(url.origin+url.pathname)
    const raw=await downloadPart(part.url,fetch)
    size+=raw.length
    if(size>12*1024*1024)throw Error('超出下载上限')
    rows.push(...parseDayCsv(new TextDecoder('utf-8',{fatal:true}).decode(raw),day,item.query!.fields))
  }
  const snapshot=daySnapshot(contentScope,rows,cursor?.digest)
  const summary=summarizeSearchRows(rows)
  const [products]=summary.sources.length?await Promise.all([
    promotedProducts(session,c.externalId).catch(()=>null),
    attachKeywordState(summary,session,c.externalId,fetch)
  ]):[null]
  const sources=summary.sources.map(s=>({...s,products:products&&s.ref?products.get(s.ref)??[]:undefined}))
  const resumed=cursor?.completed&&cursor.id===item.reportId?cursor:undefined
  if(!resumed||snapshot.digest!==resumed.digest)await save(resumed?.completed??Date.now(),snapshot.digest)
  return {material:{report:item.reportId,day,digest:snapshot.digest,rows},response:{...meta,status:'ready' as const,items:summary.items,sources,rowCount:rows.length,
    version:null,dayDigest:snapshot.digest,checked:['V1 美国站商品推广 · 美元','单日指纹 '+snapshot.digest.slice(0,12)+' · '+snapshot.comparison,...summary.checked],configurationComplete:summary.configurationComplete,cachedResult:false,
    downloadedAt:new Date().toISOString()}}
}

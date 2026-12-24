import {NextRequest,NextResponse} from 'next/server'
import {z} from 'zod'
import {prisma} from '@/lib/prisma'
import {getUserFromRequest} from '@/lib/auth-unified'
import {inspectManualReport,importSearchReport,manualArchiveState} from '@/lib/ads/report-import'

const input=z.object({accountId:z.string().min(1).max(100),version:z.string().datetime(),confirm:z.literal(true)}).strict()
function reply(status:number,message:string,retrySeconds?:number,endDate?:string,busy?:boolean,reportVersion?:string,issue?:"conflict"|"unverified",resumeKey?:string,receiptVersion?:string,continueKey?:string,peer?:boolean,diagnostics?:Pick<NonNullable<Awaited<ReturnType<typeof manualArchiveState>>>,'accountScope'|'capabilities'>){
  return NextResponse.json({message,retrySeconds,endDate,busy,reportVersion,issue,resumeKey,receiptVersion,continueKey,accountScope:diagnostics?.accountScope,capabilities:diagnostics?.capabilities,peer:peer||undefined},{status,headers:{'Cache-Control':'private, no-store'}})
}
export async function POST(req:NextRequest){
  if(process.env.NODE_ENV!=='development')return reply(404,'仅供开发验收')
  const host=req.headers.get('host')
  if(!host||!['localhost:3001','127.0.0.1:3001'].includes(host)||req.headers.get('origin')!=='http://'+host||
    req.headers.get('content-type')?.split(';')[0]!=='application/json')return reply(403,'请从本机看板操作')
  const actor=await getUserFromRequest(req)
  if(!actor?.id)return reply(401,'请重新登录')
  const body=await req.json().catch(()=>null)
  if(body?.action==='inspect'){
    const check=input.omit({confirm:true}).extend({action:z.literal('inspect'),key:z.string().regex(/^[a-f0-9]{64}$/)}).strict().safeParse(body)
    if(!check.success)return reply(400,'请核对原任务')
    try{
      const {accountId,version,key}=check.data
      const result=await inspectManualReport(prisma,actor.id,accountId,version,key)
      if(result.retrySeconds)return reply(429,'请稍后再核对平台状态。',result.retrySeconds)
      return NextResponse.json({message:result.message,platformState:result.platformState},{headers:{'Cache-Control':'private, no-store'}})
    }catch{return reply(409,'未能核实平台状态，请先核对本人任务和等待时间。')}
  }
  const parsed=input.extend({continueKey:z.string().regex(/^[a-f0-9]{64}$/).optional(),resumeKey:z.string().regex(/^[a-f0-9]{64}$/).optional()}).safeParse(body)
  if(!parsed.success||parsed.data.continueKey&&parsed.data.resumeKey)return reply(400,'请刷新账户后重试')
  try{
    const result=await importSearchReport(prisma,actor.id,parsed.data.accountId,fetch,undefined,undefined,parsed.data.version,parsed.data.resumeKey,parsed.data.continueKey)
    const period=result.startDate+' 至 '+result.endDate+' · '
    if(result.status==='pending'){
      if('localWait' in result&&result.localWait)
        return reply(202,period+'仍在上次请求的等待期内，本次未访问亚马逊。请到时续查。',result.retrySeconds,result.endDate)
      const stage=result.state==='throttled'?'平台限流':result.state==='processing'?'平台生成中':'平台排队中'
      const elapsed=result.ageMinutes==null?'':' · 提交至今 '+result.ageMinutes+' 分钟'
      return reply(202,period+stage+elapsed+'。请按提示时间续查。',result.retrySeconds,result.endDate)
    }
    return reply(200,period+(result.empty?'本期无明细':result.saved?.created?'已归档并登记导入凭证':'同版本已归档，未重复导入'),undefined,result.endDate,undefined,result.saved?.id)
  }catch(e){
    if(e instanceof Error&&/^(平台报告已过期|平台生成报告失败)/.test(e.message))
      return reply(409,'亚马逊未找到原报告或报告生成失败，本次未归档。请核对已有归档和当前期间，再决定是否重新申请。')
    if(e instanceof Error&&e.message==='原任务已变化')return reply(409,'原任务已变化，未向平台发送请求。请核对当前任务后重新确认。')
    if(e instanceof Error&&e.message==='同期报告已申请')return reply(409,'该账户近两小时已有同期任务，未重复申请。请由原操作人续查，或点击仅核对归档查看结果。')
    if(e instanceof Error&&e.message==='人工归档进行中')return reply(409,'该账户正在归档，请稍后仅核对归档，无需重复提交。')
    if(e instanceof Error&&e.message==='缺少报表归档权限')return reply(403,'需要广告查看及管理权限')
    return reply(409,'未确认归档，请先核对账户版本、平台授权和已有报告。')
  }
}

export async function GET(req:NextRequest){
  if(process.env.NODE_ENV!=='development')return reply(404,'仅供开发验收')
  if(!['localhost:3001','127.0.0.1:3001'].includes(req.headers.get('host')??''))return reply(403,'仅限本机')
  const actor=await getUserFromRequest(req)
  if(!actor?.id)return reply(401,'请重新登录')
  const params=req.nextUrl.searchParams
  const parsed=input.omit({confirm:true}).extend({endDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()}).safeParse(Object.fromEntries(params))
  if(!parsed.success||Array.from(params).length!==(params.has('endDate')?3:2))return reply(400,'请刷新账户')
  try{
    const state=await manualArchiveState(prisma,actor.id,parsed.data.accountId,parsed.data.version,parsed.data.endDate,req.headers.get('x-archive-receipt')??undefined)
    if(!state)return reply(403,'请刷新账户及权限')
    if(state.busy)return reply(200,'该账户正在归档，稍后将重新核对。',state.retrySeconds,state.pending?state.endDate:undefined,true)
    const labels={verified:'最近归档明细及导入凭证核对通过',missing:'暂无归档',empty:'本人有空报告凭证',
      conflict:'空报告和归档并存，请复查',unverified:'归档核验失败，请复查'}
    const localTime=(iso:string)=>new Date(iso).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})
    const last=state.task?.lastWait
    const progress=state.peer?'其他操作人近两小时有同期续查记录，平台当前状态未核实。请由原操作人续查或核对已有归档。':state.task?'本人有待续查记录，平台当前状态未核实 · 亚马逊报告编号尾号 '+state.task.reportSuffix+' · ERP 首次记录（北京时间）'+localTime(state.task.recordedAt)+
      (last?' · 上次等待记录 '+localTime(last.at)+'（'+(last.state==='processing'?'生成中':last.state==='throttled'?'限流':'等待生成')+'）':'')+' · ':''
    const outcome=state.receiptAction==='reused'?' · 本次续查复用同版本归档，未重复导入':state.receiptAction==='created'?' · 本次续查新增归档':''
    return reply(200,state.startDate+' 至 '+state.endDate+' · '+progress+labels[state.status]+outcome,state.retrySeconds,state.pending?state.endDate:undefined,undefined,state.reportVersion,
      state.status==="conflict"||state.status==="unverified"?state.status:undefined,state.resumeKey,state.receiptVersion,state.continueKey,state.peer,state)
  }catch{return reply(409,'暂时无法核对，请检查原任务期间')}
}

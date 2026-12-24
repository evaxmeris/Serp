import {runScheduledDay} from '@/lib/ads/day-schedule'
import {pacificDay} from '@/lib/ads/live-report'
import {dailyHealthScope,reportTrigger,reportHealthScope} from '@/lib/ads/report-trigger'
import {timingSafeEqual} from 'node:crypto'
import {NextRequest,NextResponse} from 'next/server'
import {prisma} from '@/lib/prisma'
import {runScheduledReport} from '@/lib/ads/report-schedule'

// 只向已验证的本机调度器返回固定分类，不透传平台响应、任务编号和异常正文。
function reasonFor(error:unknown){
  const message=error instanceof Error?error.message:''
  if(/^(委托版本已变化|报表执行人不能自批|未配置报表委托|缺少报表归档权限|账户版本变化|账户或授权已变更)/.test(message))return 'grant'
  if(/^(加密配置不完整|配置读取失败|缺少有效美站绑定|刷新授权失败|美国站授权与绑定账户不符)/.test(message))return 'account'
  if(/^(未完成报表已超出|报表断点|原任务期间|轮询间隔|轮询状态|轮询缺少报表断点|已有其他报表任务)/.test(message))return 'checkpoint'
  if(/^(单日|归档账户标记|归档内容或账户归属变化|报告归属冲突|已完成归档|委托完成记录|空报告|同一委托期间|历史报告|搜索词明细|广告组与报告汇总|报表类型或日期|报告编号不匹配)/.test(message))return 'reconcile'
  if(/^(V1 报告接口|V1 生成失败|平台报告已过期|平台生成报告失败|报表接口返回)/.test(message))return 'platform'
  return 'unknown'
}

function reply(status:number,data:object={}){
  return NextResponse.json(data,{status,headers:{'Cache-Control':'no-store'}})
}

// 宿主机单轮触发。调度者不能指定账户、期间、恢复动作或替换委托版本。
export async function POST(req:NextRequest){
  const config=reportTrigger()
  if(config.status!=='configured')return reply(404)
  const {token,id,digest}=config
  if(!['localhost:3001','127.0.0.1:3001'].includes(req.headers.get('host')??'')||
    req.headers.has('origin')||req.headers.has('cookie'))return reply(403)
  const supplied=req.headers.get('x-ads-report-token')??''
  if(!/^[a-f0-9]{64}$/.test(supplied)||!timingSafeEqual(Buffer.from(token),Buffer.from(supplied)))return reply(401)
  if(req.nextUrl.search||req.body!==null)return reply(400)
  const expected=req.headers.get('x-ads-expected-scope')
  const now=new Date()
  const weekly=reportHealthScope(id,digest)
  const window=expected&&process.env.ADS_REPORT_DAY_DEV==='1'?
    (['today','yesterday'] as const).find(w=>dailyHealthScope(id,digest,w,pacificDay(now,w==='yesterday').startDate)===expected):undefined
  if(expected!==null&&expected!==weekly&&!window)return reply(403)
  const scope=expected??weekly
  function scoped(status:number,data:object){
    const response=reply(status,data)
    response.headers.set('x-ads-health-scope',scope)
    return response
  }
  try{
    const result=window?await runScheduledDay(prisma,id,digest,window,pacificDay(now,window==='yesterday').startDate)
      :await runScheduledReport(prisma,id,fetch,undefined,digest)
    if(result.status==='pending')return scoped(202,{status:result.status,state:result.state,retrySeconds:result.retrySeconds})
    return scoped(200,{status:'ready',empty:result.empty,reused:'reused' in result&&!!result.reused})
  }catch(error){
    if(error instanceof Error&&error.message==='本轮报表已被认领')return scoped(409,{status:'busy'})
    return scoped(503,{status:'review_required',reason:reasonFor(error)})
  }
}

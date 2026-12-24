import type {TermItem} from '@/lib/ads/term-insights'
import {reviewCell,weeklyTermCsv,weeklyMovers} from '@/lib/ads/term-review'
import {dailyHealth,reportHealth} from '@/lib/ads/report-health'
import {recentWindows} from '@/lib/ads/report-import'
import {reportTrigger} from '@/lib/ads/report-trigger'
import {NextRequest,NextResponse} from 'next/server'
import {z} from 'zod'
import {getUserFromRequest} from '@/lib/auth-unified'
import {prisma} from '@/lib/prisma'
import {grantDigest,reportGrantInbox,requestReportGrant,reviewReportGrant,decideReportGrant} from '@/lib/ads/report-grant'
import {activeUsAccount,currentAdsAdmin,currentAdsViewer} from '@/lib/ads/bid-market'

// 开发环境默认关闭。委托管理与调度执行解耦，接口不接受执行身份或投放指令。
const id=z.string().uuid()
const command=z.discriminatedUnion('action',[
  z.object({action:z.literal('REQUEST'),id,accountId:z.string().min(1).max(100),
    approver:z.string().min(1).max(100),startsAt:z.string().datetime(),expiresAt:z.string().datetime()}).strict(),
  z.object({action:z.enum(['APPROVE','REJECT','REVOKE']),id,digest:z.string().regex(/^[a-f0-9]{64}$/)}).strict()
])
function reply(status:number,data:object={}){
  return NextResponse.json(data,{status,headers:{'Cache-Control':'private, no-store'}})
}
async function handle(req:NextRequest){
  if(process.env.NODE_ENV==='production')return reply(404)
  const managementOff=process.env.ADS_REPORT_GRANTS_DEV!=='1'
  if(managementOff&&(req.method!=='GET'||!req.nextUrl.searchParams.get('statusFor')||
    [...req.nextUrl.searchParams.keys()].length!==1))return reply(404)
  const host=req.headers.get('host')
  if(!host||!['localhost:3001','127.0.0.1:3001'].includes(host)||
    (req.headers.get('origin')!==null&&req.headers.get('origin')!=='http://'+host)||
    (req.method==='POST'&&(!req.headers.get('origin')||req.headers.get('content-type')?.split(';')[0]!=='application/json')))return reply(403)
  const actor=await getUserFromRequest(req)
  if(!actor?.id)return reply(401)
  if(!await currentAdsViewer(prisma,actor.id)||!await currentAdsAdmin(prisma,actor.id))return reply(403)
  if(req.method==='GET'){
    const params=req.nextUrl.searchParams
    const selectors=['inboxFor','statusFor','id'].filter(k=>params.has(k))
    if(selectors.length!==1||[...selectors,'openWindow','exportWeek','breakdown'].some(k=>params.getAll(k).length>1))return reply(400)
    if(!params.has('statusFor')&&['openWindow','exportWeek','breakdown'].some(k=>params.has(k)))return reply(400)
    const inbox=req.nextUrl.searchParams.get('inboxFor')
    if(inbox!==null){
      try{
        const data=await reportGrantInbox(prisma,actor.id,inbox)
        return data?reply(200,data):reply(404)
      }catch{return reply(403)}
    }
    const account=req.nextUrl.searchParams.get('statusFor')
    if(account!==null){
      if(!await activeUsAccount(prisma,account,true))return reply(404)
      // Only report the switch state. Do not list delegates, read grants or enable scheduling.
      if(managementOff)return reply(200,{status:'managementOff'})
      const config=reportTrigger()
      if(config.status!=='configured')return reply(200,{status:config.status})
      const grant=await reviewReportGrant(prisma,actor.id,config.id)
      if(!grant||grant.accountId!==account)return reply(200,{status:'missing'})
      if(grant.state!=='approved'||!grant.enabled||grant.digest!==config.digest||grant.accountName===null||
        Date.parse(grant.expiresAt)<=Date.now()||grant.executor===grant.approver)return reply(200,{status:'invalid'})
      const participantsActive=async()=>{
        for(const user of [grant.executor,grant.approver]){
          if(!await currentAdsViewer(prisma,user)||!await currentAdsAdmin(prisma,user))return false
        }
        return true
      }
      if(!await participantsActive())return reply(200,{status:'invalid'})
      if(Date.parse(grant.startsAt)>Date.now())return reply(200,{status:'waiting'})
      const active=await prisma.systemConfig.findFirst({where:{key:'ads.sp.lease.'+grant.digest,
        updatedAt:{gt:new Date(Date.now()-300000)}},select:{id:true}})
      const row=await prisma.systemConfig.findUnique({where:{key:'ads.sp.grant.'+config.id}})
      if(!row||grantDigest(row)!==grant.digest)return reply(200,{status:'invalid'})
      const key=req.nextUrl.searchParams.get('openWindow')
      const week=req.nextUrl.searchParams.get('exportWeek')
      const detail=req.nextUrl.searchParams.get('breakdown')
      if(detail!==null&&(!week||!['term','movers'].includes(detail)))return reply(400)
      const terms:{before?:TermItem[];after?:TermItem[]}={}
      if(week!==null&&(key!==null||!(/^[a-f0-9]{64}$/).test(week)))return reply(400)
      if(key!==null&&!/^[a-f0-9]{64}$/.test(key))return reply(400)
      const {windows,poll,baseline,baselineIssue}=await recentWindows(prisma,grant,row.id+'/'+row.updatedAt.toISOString(),key??undefined,detail?(period,items)=>{terms[period]=items}:undefined)
      // 归档校验期间可能发生调岗、账户重绑或委托到期。
      const hostRun=await reportHealth(config.id,config.digest)
      const dailyRuns=process.env.ADS_REPORT_DAY_DEV==='1'?await dailyHealth(config.id,config.digest):undefined
      const current=await reviewReportGrant(prisma,actor.id,config.id)
      if(!current||current.digest!==grant.digest||current.accountName===null||
        !await activeUsAccount(prisma,account,true)||!await participantsActive()||
        Date.parse(current.expiresAt)<=Date.now())return reply(200,{status:'invalid'})
      if(week){
        const now=windows[0]
        if(!baseline||baseline.analysisKey!==week||now.verification!=='verified'||!('metrics' in now)||!now.metrics)return reply(409)
        if(detail){
          if(!terms.before||!terms.after)return reply(409)
          if(detail==='movers')return reply(200,weeklyMovers(terms.before,terms.after))
          const csv=weeklyTermCsv(current.accountName,{...baseline,items:terms.before},{...now,items:terms.after})
          return new NextResponse(csv,{headers:{'Cache-Control':'private, no-store','Content-Type':'text/csv; charset=utf-8',
            'Content-Disposition':'attachment; filename="weekly-terms-'+now.endDate+'.csv"'}})
        }
        const a=baseline.metrics,b=now.metrics
        const header=['站点','账户','范围','美西开始日','美西结束日','搜索词数','点击','花费 USD','7 天订单','7 天销售额 USD','ACoS %','ACoS 差额（百分点）']
        const row=(label:string,period:{startDate:string;endDate:string},m:typeof a)=>[
          '美国站',current.accountName,label,period.startDate,period.endDate,m.terms,m.clicks,m.spend,m.orders,m.sales,m.acos?.toFixed(2),null]
        const diff=(to:number,from:number)=>(Math.round(to*1e6)-Math.round(from*1e6))/1e6
        const change=['美国站',current.accountName,'本期减前期',null,null,b.terms-a.terms,b.clicks-a.clicks,
          diff(b.spend,a.spend),a.orders===null||b.orders===null?null:b.orders-a.orders,diff(b.sales,a.sales),null,
          a.acos===null||b.acos===null?null:Number((b.acos-a.acos).toFixed(2))]
        const csv=[header,row('前 7 天',baseline,a),row('本期',now,b),change]
          .map(line=>line.map(value=>typeof value==='number'?String(value):reviewCell(value)).join(',')).join('\r\n')
        return new NextResponse('\uFEFF'+csv,{headers:{'Cache-Control':'private, no-store','Content-Type':'text/csv; charset=utf-8',
          'Content-Disposition':'attachment; filename="search-terms-'+now.endDate+'.csv"'}})
      }
      if(key){
        if(baseline?.analysisKey===key&&baseline.reportId)return reply(200,{reportId:baseline.reportId})
        const match=windows.find(w=>'analysisKey' in w&&w.analysisKey===key)
        return match&&'reportId' in match&&match.reportId?reply(200,{reportId:match.reportId}):reply(409)
      }
      return reply(200,{status:active?'running':'configured',windows,poll,hostRun,dailyRuns,baseline,baselineIssue})
    }
    const parsed=id.safeParse(req.nextUrl.searchParams.get('id'))
    if(!parsed.success)return reply(400)
    const detail=await reviewReportGrant(prisma,actor.id,parsed.data)
    return detail?reply(200,{data:detail,isExecutor:detail.executor===actor.id}):reply(404)
  }
  const parsed=command.safeParse(await req.json().catch(()=>null))
  if(!parsed.success)return reply(400)
  const body=parsed.data
  try{
    if(body.action==='REQUEST'){
      const {id,accountId,approver,startsAt,expiresAt}=body
      const digest=await requestReportGrant(prisma,actor.id,id,{accountId,approver,startsAt,expiresAt})
      return reply(201,{id,digest})
    }
    const current=await reviewReportGrant(prisma,actor.id,body.id)
    if(!current)return reply(404)
    if(actor.id!==current.approver&&body.action!=='REVOKE')return reply(403)
    const digest=await decideReportGrant(prisma,actor.id,body.id,body.digest,body.action)
    return reply(200,{id:body.id,digest})
  }catch{
    return reply(409,{message:'委托未生效，请重新核对版本、授权和有效期。'})
  }
}
export const GET=handle
export const POST=handle

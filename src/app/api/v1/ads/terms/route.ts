import {NextRequest,NextResponse} from 'next/server'
import {getUserFromRequest} from '@/lib/auth-unified'
import {hasPermission} from '@/lib/permissions'
import {currentAdsViewer,usMarketplaceId} from '@/lib/ads/bid-market'
import {termInsights,reconcileTerms} from '@/lib/ads/term-insights'
import {verifiedArchiveRows,hasSingleImport} from '@/lib/ads/report-archive'
import {pacificDay} from '@/lib/ads/live-report'
import {ownerFreshness} from '@/lib/ads/owner-freshness'
import {prisma} from '@/lib/prisma'

// 只读美国站搜索词汇总，不返回完整报表或授权配置。
export async function GET(req:NextRequest){
  const reply=(data:unknown,status=200)=>NextResponse.json(data,{status,headers:{'Cache-Control':'private, no-store'}})
  const user=await getUserFromRequest(req)
  if(!user)return reply({},401)
  const allowed=async()=>await hasPermission(user.id,'ads:view')&&await currentAdsViewer(prisma,user.id)
  if(!await allowed())return reply({},403)
  const params=req.nextUrl.searchParams
  const id=params.get('reportId'),adAccountId=params.get('accountId')
  if(params.has('latestDay')){
    const version=params.get('accountVersion')
    if(!adAccountId?.trim()||!version||params.get('latestDay')!=='1'||
      [...params.keys()].some(k=>!['accountId','accountVersion','latestDay'].includes(k)||params.getAll(k).length!==1))return reply({},400)
    try{
      const {latestDay}=await import('@/lib/ads/day-archive')
      const data=await latestDay(prisma,user.id,adAccountId,version,pacificDay(new Date(),false).startDate)
      return data&&await allowed()?reply(data):reply({},404)
    }catch{return reply({},404)}
  }
  if(params.has('day')){
    const version=params.get('accountVersion')
    const day=params.get('day')!
    const page=params.get('page')??'1'
    if(!adAccountId?.trim()||!version||!/^\d{4}-\d{2}-\d{2}$/.test(day)||!Number.isFinite(Date.parse(day))||
      new Date(day).toISOString().slice(0,10)!==day||!/^[1-9]\d{0,2}$/.test(page)||Number(page)>500||
      [...params.keys()].some(k=>!['accountId','accountVersion','day','page'].includes(k)||params.getAll(k).length!==1))return reply({},400)
    try{
      const {dayVersions}=await import('@/lib/ads/day-archive')
      const data=await dayVersions(prisma,user.id,adAccountId,version,day,Number(page))
      return data&&await allowed()?reply(data):reply({},404)
    }catch{return reply({},404)}
  }
  if(!id?.trim()||!adAccountId?.trim()||['accountId','reportId','coverage','accountVersion'].some(key=>params.getAll(key).length>1))
    return reply({},400)
  const accountVersion=params.get('accountVersion')
  if(accountVersion!==null&&(!Number.isFinite(Date.parse(accountVersion))||
    new Date(accountVersion).toISOString()!==accountVersion))return reply({},400)
  if(id.startsWith('spd_')){
    if(!accountVersion||params.has('coverage')||!/^spd_[a-f0-9]{64}$/.test(id))return reply({},400)
    try{
      const {readDay}=await import('@/lib/ads/day-archive')
      const result=await readDay(prisma,user.id,adAccountId,accountVersion,id)
      return result&&await allowed()?reply(result):reply({},404)
    }catch{return reply({},404)}
  }
  const where={id,adAccountId,reportType:'SEARCH_TERM',adAccount:{platformCode:'amazon',isActive:true,
    deletedAt:null,marketplaceId:usMarketplaceId,marketplace:{isActive:true,currency:'USD',code:'US'}}}
  const report=await prisma.adReport.findFirst({where,select:{consistencyCheck:true,rawRows:true,updatedAt:true,rowCount:true,summary:true,
    source:true,startDate:true,endDate:true,adAccount:{select:{updatedAt:true,externalId:true}}}})
  if(!report)return reply({},404)
  try{
    const api=report.source==='API'
    if(!api&&(report.source!=='MANUAL_UPLOAD'||id.startsWith('sp_')))return reply({},422)
    const {externalId,updatedAt}=report.adAccount
    if(accountVersion!==null&&accountVersion!==updatedAt.toISOString())return reply({},409)
    if(api&&(!externalId||!await hasSingleImport(prisma,id,adAccountId,report,report.rowCount)))return reply({},422)
    const rows=api?verifiedArchiveRows(id,{accountId:adAccountId,profileId:externalId!,
      startDate:report.startDate.toISOString().slice(0,10),endDate:report.endDate.toISOString().slice(0,10)},report.rawRows,report.consistencyCheck):report.rawRows
    const data=termInsights(rows)
    const issues=reconcileTerms(data,report.rowCount,report.summary)
    if(api&&issues.length)return reply({},422)
    // 仅读取通过内容和账户核验的归档日期，不接受外部传入的日期或店铺。
    const orderWindow=api&&req.nextUrl.searchParams.get('coverage')==='1'
      ?(await ownerFreshness(prisma,user.id,adAccountId,new Date(),{
        startDate:report.startDate.toISOString().slice(0,10),endDate:report.endDate.toISOString().slice(0,10)
      }).catch(()=>null))?.orderWindow:undefined
    const canInspectSite=orderWindow?.availability&&await prisma.userRole.findFirst({where:{userId:user.id,
      user:{isApproved:true,isActive:true,disabledAt:null},role:{isActive:true,name:'super-admin'}},select:{id:true}})
    // 订单查询期间导入证据可能失效。最终核验在同一快照中完成，失败时不返回任一侧数据。
    const status=await prisma.$transaction(async tx=>{
      const current=await tx.adReport.findFirst({where:{...where,updatedAt:report.updatedAt,source:report.source,
        adAccount:{...where.adAccount,updatedAt,externalId}},select:{id:true}})
      if(!current)return 403
      if(api&&!await hasSingleImport(tx,id,adAccountId,report,report.rowCount))return 422
      return 200
    },{isolationLevel:'RepeatableRead'})
    if(!await allowed())return reply({},403)
    if(status!==200)return reply({},status)
    return reply({...data,issues,orderWindow:canInspectSite?{...orderWindow,canInspectSite:true}:orderWindow,source:report.source,...(api?{archive:{id,accountId:adAccountId,accountVersion:updatedAt.toISOString(),
      startDate:report.startDate.toISOString(),endDate:report.endDate.toISOString()}}:{})})
  }catch{return reply({},422)}
}

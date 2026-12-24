import {dailyArchiveStatus} from '@/lib/ads/day-archive'
import {accountPermission} from '@/lib/ads/account-permission'
import {ownerFreshness} from '@/lib/ads/owner-freshness'
import {NextRequest,NextResponse} from 'next/server'
import {getUserFromRequest} from '@/lib/auth-unified'
import {prisma} from '@/lib/prisma'
import {currentAdsAdmin,currentAdsViewer,usMarketplaceId} from '@/lib/ads/bid-market'
import {hasPermission} from '@/lib/permissions'
import {decrypt} from '@/lib/crypto-utils'
import {dailyReport} from '@/lib/ads/day-report'
import {onlineResume} from '@/lib/ads/report-import'
import {archiveStatus,reportVersion} from '@/lib/ads/report-archive'
import {readSearchReport,resumeWindow,pacificDay} from '@/lib/ads/live-report'
import {AdsReadError,readUSAds} from '@/lib/ads/live-read'

// Short-lived server-side references keep caller-supplied SKUs out of inventory queries.
const scopes=new Map<string,{user:string;account:string;version:string;pacificDate?:string;expires:number;products:{sku:string;asin:string}[]}>()
function reply(status:number,data:object){
  return NextResponse.json(data,{status,headers:{'Cache-Control':'private, no-store'}})
}
export async function POST(request:NextRequest){
  const actor=await getUserFromRequest(request)
  const deny=()=>reply(403,{message:'实时查询需广告查看及管理权限，并绑定有效的美国站账户。'})
  if(!actor?.id)return reply(401,{message:'请重新登录 ERP'})
  if(request.headers.get('content-type')!=='application/json'||!request.headers.get('origin')||
    new URL(request.headers.get('origin')!,request.url).host!==request.headers.get('host'))return deny()
  const body=await request.json().catch(()=>null)
  const id=body?.accountId
  if(typeof id!=='string'||!id||id.length>100)return deny()
  // 活动查询只接收账户编号和版本。无效的报表请求不得回退为另一次平台查询。
  if((body.action==='promotedStock'||body.action==='verifyExport')?Object.keys(body).some(k=>!['accountId','accountVersion','action','scope'].includes(k)):
     body.action==='searchReport'?Object.keys(body).some(k=>!['accountId','accountVersion','action','period','window'].includes(k)):
     Object.keys(body).some(k=>k!=='accountId'&&k!=='accountVersion'))return reply(400,{message:'请核对广告查询类型和期间'})
  const version=body.accountVersion
  if(version!==undefined&&(typeof version!=='string'||!Number.isFinite(Date.parse(version))||new Date(version).toISOString()!==version))
    return reply(400,{message:'请刷新账户版本'})
  async function allowed(userId:string){
    return await hasPermission(userId,'ads:view') && await hasPermission(userId,'ads:admin') &&
      await currentAdsViewer(prisma,userId) && await currentAdsAdmin(prisma,userId)
  }
  const where={id,platformCode:'amazon',marketplaceId:usMarketplaceId,isActive:true,deletedAt:null,
    marketplace:{is:{isActive:true,code:'US',currency:'USD'}}}
  try {
    if(!await allowed(actor.id))return deny()
    const row=await prisma.adAccount.findFirst({where,select:{updatedAt:true,clientId:true,clientSecret:true,refreshToken:true,externalId:true}})
    if(!row||!row.externalId||!/^\d{1,24}$/.test(row.externalId))return deny()
    if(version!==undefined&&version!==row.updatedAt.toISOString())
      return reply(409,{code:'ACCOUNT_CHANGED',message:'广告账户绑定已变化，请刷新账户后重新读取，勿沿用旧版试算。'})
    function issueScope(version:string,products:{sku:string;asin:string}[]=[],pacificDate?:string){
      for(const [key,item] of scopes)if(item.expires<=Date.now())scopes.delete(key)
      if(scopes.size>=64)scopes.delete(scopes.keys().next().value!)
      const key=crypto.randomUUID()
      scopes.set(key,{user:actor!.id,account:id,version,pacificDate,expires:Date.now()+1800000,products})
      return key
    }
    if(body.action==='promotedStock'||body.action==='verifyExport'){
      const scope=scopes.get(body.scope)
      if(!scope||scope.user!==actor.id||scope.account!==id||scope.version!==row.updatedAt.toISOString()||scope.expires<=Date.now())return deny()
      const crossed=()=>scope.pacificDate!==undefined&&scope.pacificDate!==pacificDay(new Date(Date.now())).startDate
      const expired=()=>reply(409,{code:'REPORT_WINDOW_EXPIRED',message:'美西日期已变化，请重新读取日报后核对库存或导出。'})
      if(crossed())return expired()
      if(body.action==='verifyExport')return reply(200,{verified:true})
      if(!scope.products.length)return deny()
      const evidence=await ownerFreshness(prisma,actor.id,id,new Date(),undefined,scope.version,false,scope.products)
      if(!evidence?.productStock||!await allowed(actor.id))return deny()
      if(scopes.get(body.scope)!==scope||scope.expires<=Date.now())return deny()
      if(crossed())return expired()
      return reply(200,{stock:evidence.productStock})
    }
    function read(value:string|null){
      if(!value||!/^[a-f0-9]{60,}$/.test(value))throw new AdsReadError('账户加密配置不完整')
      const plain=decrypt(value)
      if(!plain||plain===value)throw new AdsReadError('无法读取授权，请检查服务器配置')
      return plain
    }
    const credentials={clientId:read(row.clientId),clientSecret:read(row.clientSecret),
      refreshToken:read(row.refreshToken),externalId:row.externalId}
    if(body.action==='searchReport'&&['today','yesterday'].includes(body.window)){
      const currentDay=()=>pacificDay(new Date(Date.now()),body.window==='yesterday').startDate
      const issuedAt=new Date(Date.now())
      const day=pacificDay(issuedAt,body.window==='yesterday').startDate
      if(body.period!==undefined&&(body.period?.startDate!==day||body.period?.endDate!==day))
        return reply(409,{code:'REPORT_WINDOW_EXPIRED',message:'美西日期已变化，请重新读取最新窗口。'})
      const daily=await dailyReport(credentials,day,id,row.updatedAt.toISOString())
      const products=daily.status==='ready'?daily.sources.flatMap(s=>s.products??[]):[]
      const accountScope=await accountPermission(prisma,id,row.updatedAt.toISOString())
      const archive=accountScope==='present'&&daily.status==='ready'&&Number.isSafeInteger(daily.rowCount)&&daily.rowCount>=0?
        await dailyArchiveStatus(prisma,actor.id,id,row.updatedAt.toISOString(),day,daily.dayDigest).catch(()=>'unverified'):undefined
      if(!await allowed(actor.id)||!await prisma.adAccount.findFirst({where:{...where,updatedAt:row.updatedAt},select:{id:true}}))return deny()
      if(currentDay()!==day)return reply(409,{code:'REPORT_WINDOW_EXPIRED',message:'报告读取期间美西日期已变化，请重新读取最新窗口。'})
      const eligible=products.length>0&&products.length<=2000
      const exportScope=daily.status==='ready'?issueScope(row.updatedAt.toISOString(),eligible?products.map(({sku,asin})=>({sku,asin})):[],pacificDay(issuedAt).startDate):undefined
      return reply(200,{...daily,archive,stockScope:eligible?exportScope:undefined,exportScope,accountScope})
    }
    let period:ReturnType<typeof resumeWindow>|undefined
    if(body.action==='searchReport'){
      if(body.window!==undefined&&body.window!=='recent')return reply(400,{message:'请核对报告窗口'})
      try{period=resumeWindow(body.period,new Date(),body.window==='recent')}
      catch{return reply(409,{code:'REPORT_WINDOW_EXPIRED',message:'原报告期间已超出续查范围，请读取最新窗口。'})}
    }
    const resume=period?await onlineResume(prisma,actor.id,id,credentials.externalId,row.updatedAt.toISOString(),period):undefined
    if(resume?.peer)return reply(409,{message:'该账户近两小时已有同期归档任务，未重复申请。请核对归档或由原操作人续查。'})
    const result=period
      ?resume?.pending??await readSearchReport(credentials,fetch,period,undefined,resume?.checkpoint,{
          accountId:id,accountVersion:row.updatedAt.toISOString(),compute:rows=>reportVersion({accountId:id,profileId:credentials.externalId,...period},rows)
        })
      :await readUSAds(credentials)
    const archive=period&&'version' in result&&typeof result.version==='string'
      ?await archiveStatus(prisma,{accountId:id,profileId:credentials.externalId,...period},result.version):undefined
    if(!await allowed(actor.id)||!await prisma.adAccount.findFirst({where:{...where,updatedAt:row.updatedAt},select:{id:true}}))return deny()
    if(resume?.valid&&!await resume.valid())return reply(409,{message:'原归档任务已变化，请重新核对归档结果。'})
    if(period&&'status' in result&&result.status==='ready')
      return reply(200,{...result,archive,exportScope:issueScope(row.updatedAt.toISOString())})
    return reply(200,archive?{...result,archive}:result)
  }catch(error){
    return reply(502,{message:error instanceof AdsReadError?error.message:'读取失败，请稍后重试'})
  }
}

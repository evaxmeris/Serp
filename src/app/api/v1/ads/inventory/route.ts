import {pacificDay} from '@/lib/ads/live-report'
import {verifiedSealedConfig} from '@/lib/sync/config-security'
import {ownerFreshness} from '@/lib/ads/owner-freshness'
import {syncDiagnostic} from '@/lib/sync/sync-diagnostic'
import {financeCoverage} from '@/lib/ads/finance-coverage'
import {amazonAdapter} from '@/lib/sync/adapters/amazon'
import {usSession} from '@/lib/ads/live-read'
import {parseSkuPairs,reviewSkuPairs} from '@/lib/ads/sku-review'
import {profitCoverage} from '@/lib/ads/profit-coverage'
import {listingScope,orderProductReview} from '@/lib/ads/listing-scope'
import {decrypt,decryptCredentials} from '@/lib/crypto-utils'
import {inventoryReview} from '@/lib/ads/inventory-review'
import {NextRequest,NextResponse} from 'next/server'
import {getUserFromRequest} from '@/lib/auth-unified'
import {prisma} from '@/lib/prisma'
import {usMarketplaceId} from '@/lib/ads/bid-market'

// 旧快照没有店铺归属，仅允许全局超级管理员核对站点镜像，禁止按广告账户推断。
export async function GET(request:NextRequest){
  const reply=(data:unknown,status=200)=>NextResponse.json(data,{status,headers:{'Cache-Control':'private, no-store'}})
  const actor=await getUserFromRequest(request)
  if(!actor?.id)return reply({},401)
  const params=request.nextUrl.searchParams
  const account=params.get('accountId')
  const version=params.get('accountVersion')
  const window=params.get('window')
  if(window!==null&&(!['recent','today','yesterday'].includes(window)||!account||params.getAll('window').length!==1))return reply({},400)
  if(params.getAll('accountId').length>1||params.getAll('accountVersion').length>1||
    (version!==null&&(!account||!Number.isFinite(Date.parse(version))||new Date(version).toISOString()!==version)))return reply({},400)
  if(account!==null){
    if(!account.trim()||account!==account.trim()||account.length>100)return reply({},400)
    const now=new Date()
    const day=window==='today'||window==='yesterday'?pacificDay(now,window==='yesterday'):undefined
    const data=await ownerFreshness(prisma,actor.id,account,now,day,version??undefined,window==='recent')
    return data?reply(data):reply({},404)
  }
  const allowed=()=>prisma.userRole.findFirst({where:{userId:actor.id,
    user:{isApproved:true,isActive:true,disabledAt:null},role:{isActive:true,name:'super-admin'}},select:{id:true}})
  if(!await allowed())return reply({},403)
  const rows=await prisma.platformInventorySnapshot.findMany({
    where:{platformCode:'amazon',marketplaceId:usMarketplaceId},
    select:{sku:true,asin:true,availableQty:true,reservedQty:true,inboundQty:true,syncedAt:true},
    orderBy:[{availableQty:'asc'},{sku:'asc'}],take:501})
  // 独立于前 500 条展示范围，仅按站点汇总缺失标记，不推断历史记录所属店铺。
  const [gaps]=await prisma.$queryRaw<Array<{orders:number;stock:number}>>`
    SELECT
      (SELECT count(*)::int FROM platform_orders WHERE "platformCode"='amazon'
        AND "platformType"='AMAZON' AND "marketplaceId"=${usMarketplaceId}
        AND nullif(btrim("sellerId"),'') IS NULL) AS orders,
      (SELECT count(*)::int FROM platform_inventory_snapshots WHERE "platformCode"='amazon'
        AND "marketplaceId"=${usMarketplaceId} AND (
          nullif(btrim("fcDetail"->>'platformAccountId'),'') IS NULL OR
          jsonb_typeof("fcDetail"->'platformAccountId') IS DISTINCT FROM 'string' OR
          coalesce("fcDetail"->>'ownerKey','') !~ '^[a-f0-9]{64}$')) AS stock`
  // 历史任务只有站点维度。只展示站点进度，不能据此确认当前店铺归属。
  const sync=await Promise.all((['orders','fbaInventory'] as const).map(async resource=>{
    const where={platformCode:'amazon',marketplaceId:usMarketplaceId,resource}
    const [latest,success]=await Promise.all([
      prisma.platformSyncLog.findFirst({where,orderBy:[{startedAt:'desc'},{id:'desc'}],
        select:{startedAt:true,completedAt:true,status:true,errorMessage:true}}),
      prisma.platformSyncLog.findFirst({where:{...where,status:'success',completedAt:{not:null}},
        orderBy:{completedAt:'desc'},select:{completedAt:true}})
    ])
    let status=latest?.status??'none'
    if(latest){
      if(!['success','partial','failed','processing','not_supported'].includes(status))status='unknown'
      if(status==='success'&&!latest.completedAt)status='unknown'
      if(status==='processing'&&Date.now()-latest.startedAt.getTime()>30*60000)status='overdue'
    }
    return {resource,status,startedAt:latest?.startedAt??null,lastSuccess:success?.completedAt??null,
      reason:status==='overdue'?'启动已超过 30 分钟，尚无结束记录，请核对任务。':
        status==='failed'||status==='partial'?syncDiagnostic('amazon',latest?.errorMessage):null}
  }))
  if(!await allowed())return reply({},403)
  return reply({sync,gaps,rows:rows.slice(0,500),more:rows.length>500})
}

// 只读差异预检。禁止客户端指定凭证、站点和卖家，禁止在此同步或删除库存。
export async function POST(request:NextRequest){
  const reply=(data:unknown,status=200)=>NextResponse.json(data,{status,headers:{'Cache-Control':'private, no-store'}})
  const host=request.headers.get('host')
  if(!host||request.headers.get('origin')!==request.nextUrl.protocol+'//'+host||
    request.headers.get('content-type')!=='application/json')return reply({},403)
  const body=await request.json().catch(()=>null)
  let pairs
  if(body?.action==='preview'&&Object.keys(body).length===2){
    try{pairs=parseSkuPairs(body.text)}catch{return reply({},400)}
  }else if(!['compare','finance'].includes(body?.action)||Object.keys(body).length!==1)return reply({},400)
  const user=await getUserFromRequest(request)
  if(!user?.id)return reply({},401)
  const allowed=()=>prisma.userRole.findFirst({where:{userId:user.id,user:{isActive:true,isApproved:true,disabledAt:null},
    role:{name:'super-admin',isActive:true}},select:{id:true}})
  if(!await allowed())return reply({},403)
  const key={platformCode:'amazon',marketplaceId:usMarketplaceId}
  try{
    const site=await prisma.platformSyncConfig.findFirst({where:{...key,enabled:true,isSyncing:false},
      select:{id:true,updatedAt:true,credentials:true,syncIntervalMin:true}})
    if(!site)return reply({},409)
    const credentials=decryptCredentials(site.credentials)
    if((credentials.region||'na').toLowerCase()!=='na'||credentials.marketplaceId&&credentials.marketplaceId!==key.marketplaceId)return reply({},409)
    if(body.action==='finance'){
      const end=new Date(Date.now()-3*86400000)
      const start=new Date(+end-7*86400000)
      const ledger=await amazonAdapter.fetchUsFinanceAudit({...key,id:site.id,enabled:true,
        syncIntervalMin:site.syncIntervalMin,credentials},start,end)
      if(!await allowed())return reply({},403)
      const coverage=await financeCoverage(prisma,ledger,credentials.sellerId,start)
      if(!await prisma.platformSyncConfig.findFirst({where:{...key,id:site.id,updatedAt:site.updatedAt,
        enabled:true,isSyncing:false},select:{id:true}}))return reply({},409)
      if(!await allowed())return reply({},403)
      return reply({...coverage,start,end})
    }
    const live=await amazonAdapter.fetchInventorySnapshots({...key,id:site.id,syncIntervalMin:site.syncIntervalMin,enabled:true,credentials})
    if(!live.length||live.some(r=>r.platformCode!==key.platformCode||r.marketplaceId!==key.marketplaceId))return reply({},502)
    const local=await prisma.platformInventorySnapshot.findMany({where:key,select:{id:true,updatedAt:true,fcDetail:true,sku:true,fnsku:true,asin:true,availableQty:true,reservedQty:true,inboundQty:true}})
    // 暂无 SP 卖家编号时只将同站唯一广告账户作为查询候选，绝不据此建立绑定。
    let listingCheck=null
    let verifiedSeller:string|undefined
    let candidate:{id:string;updatedAt:Date}|undefined
    try{
      let sellerId=credentials.sellerId
      if(!sellerId){
        const ads=await prisma.adAccount.findMany({where:{...key,isActive:true,deletedAt:null,
          marketplace:{isActive:true,code:'US',currency:'USD'}},take:2,
          select:{id:true,updatedAt:true,clientId:true,clientSecret:true,refreshToken:true,externalId:true}})
        const a=ads[0]
        if(ads.length===1&&a?.clientId&&a.clientSecret&&a.refreshToken&&a.externalId){
          const read=(value:string)=>{
            if(!/^[a-f0-9]{60,}$/.test(value))throw Error()
            const plain=decrypt(value)
            if(!plain||plain===value)throw Error()
            return plain
          }
          const session=await usSession({clientId:read(a.clientId),clientSecret:read(a.clientSecret),refreshToken:read(a.refreshToken),externalId:a.externalId},fetch)
          candidate={id:a.id,updatedAt:a.updatedAt}
          sellerId=session.sellerId??''
        }
      }
      if(sellerId){
        const listings=await amazonAdapter.fetchListingSnapshots({...key,id:site.id,syncIntervalMin:site.syncIntervalMin,
          enabled:true,credentials:{...credentials,sellerId}})
        verifiedSeller=sellerId
        listingCheck=listingScope(key.marketplaceId,listings,live)
      }
    }catch{listingCheck=null}
    if(candidate&&!await prisma.adAccount.findFirst({where:{...key,...candidate,isActive:true,deletedAt:null},select:{id:true}}))return reply({},409)
    const accounts=await prisma.platformAccount.findMany({where:{platformType:'AMAZON',accountId:key.marketplaceId,
      isActive:true,isTest:false},select:{id:true,shopId:true,updatedAt:true},take:2})
    const preview=pairs?await reviewSkuPairs(prisma,pairs,live,listingCheck):undefined
    const {sample,coverage}=await profitCoverage(prisma,key.marketplaceId,verifiedSeller,live)
    const orderCheck=listingCheck&&sample?orderProductReview(listingCheck,live,sample):null
    const result=inventoryReview({marketplaceId:key.marketplaceId,configId:site.id,version:site.updatedAt,
      sealed:verifiedSealedConfig(site.credentials,credentials),sellerId:credentials.sellerId,configuredSite:credentials.marketplaceId,
      accounts},local,live)
    if(!await allowed())return reply({},403)
    if(!await prisma.platformSyncConfig.findFirst({where:{...key,id:site.id,updatedAt:site.updatedAt,enabled:true,isSyncing:false},select:{id:true}}))return reply({},409)
    if(!listingCheck||listingCheck.counts.conflicts||listingCheck.counts.missing||listingCheck.counts.absent){
      result.review.digest=null
      result.review.issues.push(listingCheck?'部分 FBA 商品与卖家清单不一致或未返回，待逐项核对':'未取得完整卖家商品清单')
    }
    if(preview)return reply({preview})
    return reply({...result,listingCheck,orderCheck,coverage,at:new Date().toISOString()})
  }catch{return reply({},502)}
}

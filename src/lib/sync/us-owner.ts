import {accountPermission} from '../ads/account-permission'
import {ownerFingerprint} from '@/lib/ads/owner-freshness'
import type {Prisma} from '@prisma/client'
import {prisma} from '@/lib/prisma'
import {decrypt,decryptCredentials} from '@/lib/crypto-utils'
import {usSession} from '@/lib/ads/live-read'
import {usMarketplaceId} from '@/lib/ads/bid-market'
import {amazonAdapter} from './adapters/amazon'
import {fillMissingAmazonItems} from './order-detail-fill'
import {readSealedConfig,sealedCredentials,verifiedSealedConfig} from './config-security'

const key={platformCode:'amazon',marketplaceId:usMarketplaceId}
async function snapshot(tx:Prisma.TransactionClient,actor:string){
  const admin=await tx.userRole.findFirst({where:{userId:actor,user:{isApproved:true,isActive:true,disabledAt:null},
    role:{name:'super-admin',isActive:true}},select:{id:true}})
  if(!admin)throw Error('无维护权限')
  const site=await tx.platformSyncConfig.findFirstOrThrow({where:{...key,enabled:true,isSyncing:false}})
  const ad=await tx.adAccount.findFirstOrThrow({where:{...key,isActive:true,deletedAt:null,
    marketplace:{is:{code:'US',currency:'USD',isActive:true}}}})
  const shops=await tx.platformAccount.findMany({where:{accountId:usMarketplaceId,platformType:'AMAZON'},
    select:{id:true,shopId:true,updatedAt:true,isActive:true,isTest:true},take:2})
  const shop=shops[0]
  if(shops.length!==1||!shop.isActive||shop.isTest||ad.platformAccountId&&ad.platformAccountId!==shop.id)
    throw Error('店铺冲突')
  if(await tx.syncJob.count({where:{...key,isRunning:true}}))throw Error('同步进行中')
  return {site,ad,shop}
}

// 内部维护调用。仅从两套在线授权取得身份，禁止传入卖家编号或将历史订单直接归属。
async function verifiedOwner(actor:string){
  const {site,ad,shop}=await snapshot(prisma,actor)
  if(!ad.externalId||!/^[a-f0-9]{64}$/i.test(process.env.ENCRYPTION_KEY??''))throw Error('授权配置未就绪')
  const reveal=(value:string|null)=>{
    if(!value||!/^[a-f0-9]{60,}$/i.test(value))throw Error('广告凭据异常')
    const result=decrypt(value)
    if(!result||result===value)throw Error('广告凭据无法读取')
    return result
  }
  const credentials=decryptCredentials(site.credentials)
  if((credentials.region||'na').toLowerCase()!=='na'||credentials.marketplaceId&&credentials.marketplaceId!==usMarketplaceId)
    throw Error('站点配置冲突')
  const {sellerId}=await usSession({externalId:ad.externalId,clientId:reveal(ad.clientId),
    clientSecret:reveal(ad.clientSecret),refreshToken:reveal(ad.refreshToken)})
  if(!sellerId||sellerId===usMarketplaceId||!/^[A-Z0-9]{2,32}$/.test(sellerId)||
    credentials.sellerId&&credentials.sellerId!==sellerId||
    shop.shopId&&shop.shopId!==usMarketplaceId&&shop.shopId!==sellerId)throw Error('卖家冲突')
  const end=Date.now()-3*86400000
  const rows=await amazonAdapter.fetchUsFinanceAudit({...site,credentials,settings:undefined},new Date(end-7*86400000),new Date(end))
  if(!rows.length||rows.some(r=>r.seller!==sellerId))throw Error('财务归属未核实')
  async function recheck(tx:Prisma.TransactionClient){
    const fresh=await snapshot(tx,actor)
    for(const [before,now] of [[site,fresh.site],[ad,fresh.ad],[shop,fresh.shop]])
      if(before.id!==now.id||+before.updatedAt!==+now.updatedAt)throw Error('配置已变化')
  }
  return {site,ad,shop,credentials,sellerId,recheck}
}

// 只读核对当前配置与最近一次绑定审计。不会请求亚马逊或自动重试写入。
async function bindingCheck(tx:Prisma.TransactionClient,actor:string,id:string){
    const {ad,shop,site}=await snapshot(tx,actor)
    if(ad.id!==id)throw Error('账户已变化')
    if(!ad.platformAccountId)return 'unbound'
    const identity=readSealedConfig(site.credentials)
    if(!shop.shopId||shop.shopId===usMarketplaceId||identity?.sellerId!==shop.shopId||
      identity.marketplaceId!==usMarketplaceId||String(identity.region||'na').toLowerCase()!=='na')return 'review'
    const audit=await tx.auditLog.findFirst({where:{action:'BIND_US_OWNER',entityType:'AdAccount',entityId:id},
      orderBy:[{createdAt:'desc'},{id:'desc'}],select:{details:true}})
    const proof=audit?.details as Record<string,unknown>|null
    return proof?.ownerKey===ownerFingerprint(shop.id,shop.shopId)&&proof.adVersion===ad.updatedAt.toISOString()
      &&proof.shop===shop.id&&proof.config===site.id?'verified':'review'
}

export async function usBindingState(actor:string,id:string){
  return prisma.$transaction(tx=>bindingCheck(tx,actor,id),{isolationLevel:'RepeatableRead'})
}

export async function usAccountScope(actor:string,id:string,version:string,register=false){
  return prisma.$transaction(async tx=>{
    if(await bindingCheck(tx,actor,id)!=='verified')throw Error('绑定待核实')
    const status=await accountPermission(tx,id,version,register?'register':'inspect')
    if(status==='created')await tx.auditLog.create({data:{action:'REGISTER_AD_SCOPE',entityType:'AdAccount',
      entityId:id,userId:actor,details:{version}}})
    return status
  },{isolationLevel:'Serializable'})
}

export async function bindUsOwner(actor:string,expected?:{id:string;version:string}){
  const {site,ad,shop,credentials,sellerId,recheck}=await verifiedOwner(actor)
  if(expected&&(expected.id!==ad.id||expected.version!==ad.updatedAt.toISOString()))throw Error('账户已变化')
  return prisma.$transaction(async tx=>{
    await recheck(tx)
    if(await tx.platformOrder.count({where:{...key,OR:[{platformAccountId:{not:shop.id}},{sellerId:{not:sellerId}}]}}))
      throw Error('历史订单归属冲突')
    if(ad.platformAccountId===shop.id&&shop.shopId===sellerId&&credentials.sellerId===sellerId&&credentials.marketplaceId===usMarketplaceId&&verifiedSealedConfig(site.credentials,credentials)){
      // 旧版绑定未记录归属指纹。只有双端重新验证通过后才能补证。
      const ownerKey=ownerFingerprint(shop.id,sellerId)
      const adVersion=ad.updatedAt.toISOString()
      const prior=await tx.auditLog.findFirst({where:{action:'BIND_US_OWNER',entityType:'AdAccount',entityId:ad.id},
        orderBy:[{createdAt:'desc'},{id:'desc'}],select:{details:true}})
      const proof=prior?.details as Record<string,unknown>|null
      if(proof?.ownerKey!==ownerKey||proof.adVersion!==adVersion||proof.shop!==shop.id||proof.config!==site.id){
        await tx.auditLog.create({data:{userId:actor,action:'BIND_US_OWNER',entityType:'AdAccount',entityId:ad.id,
          details:{shop:shop.id,config:site.id,ownerKey,adVersion,reverified:true}}})
        return {changed:false,reverified:true}
      }
      return {changed:false}
    }
    // 原凭据原样保留在加密配置中，仅备份恢复绑定所需的非敏感状态。
    const priorBinding={shopState:shop.shopId===sellerId?'seller':shop.shopId===usMarketplaceId?'market':shop.shopId===null?'null':'empty',
      linked:ad.platformAccountId===shop.id,hadSeller:!!credentials.sellerId,hadMarket:!!credentials.marketplaceId}
    const version=(row:{id:string,updatedAt:Date})=>({id:row.id,updatedAt:row.updatedAt})
    await tx.platformSyncConfig.update({where:version(site),data:{credentials:sealedCredentials(site.credentials,{sellerId,marketplaceId:usMarketplaceId})}})
    await tx.platformAccount.update({where:version(shop),data:{shopId:sellerId}})
    const bound=await tx.adAccount.update({where:version(ad),data:{platformAccountId:shop.id}})
    await tx.auditLog.create({data:{userId:actor,action:'BIND_US_OWNER',entityType:'AdAccount',entityId:ad.id,
      details:{priorBinding,shop:shop.id,ownerKey:ownerFingerprint(shop.id,sellerId),adVersion:bound.updatedAt.toISOString(),config:site.id,legacy:!verifiedSealedConfig(site.credentials,credentials)}}})
    return {changed:true}
  },{isolationLevel:'Serializable'})
}

// 受信维护任务按原选择重试。每单独立提交，已补齐的明细即为恢复依据。
export async function restoreUsOrderItems(actor:string,ids:string[]){
  if(!Array.isArray(ids)||!ids.length||ids.length>20||ids.some(id=>typeof id!=='string'||!id.trim())||
    new Set(ids).size!==ids.length)throw Error('订单批次异常')
  const {site,ad,shop,credentials,sellerId,recheck}=await verifiedOwner(actor)
  if(!verifiedSealedConfig(site.credentials,credentials)||credentials.sellerId!==sellerId||
    ad.platformAccountId!==shop.id||shop.shopId!==sellerId)throw Error('未完成卖家绑定')
  const result={filled:0,skipped:0,unmatched:0}
  for(const id of ids){
    await recheck(prisma)
    const row=await prisma.platformOrder.findFirst({where:{id,...key,platformType:'AMAZON',platformAccountId:shop.id,
      OR:[{sellerId:null},{sellerId}],status:'SHIPPED',currency:'USD',items:{equals:[]}},
      select:{id:true,updatedAt:true,platformOrderId:true,orderedAt:true,totalAmount:true,sellerId:true}})
    if(!row){result.skipped++;continue}
    const detail=await amazonAdapter.fetchOrderDetail(row.platformOrderId,{...site,credentials,settings:undefined},true)
    if(!row.orderedAt||+row.orderedAt!==+detail.createdAt||detail.status!=='SHIPPED'||
       detail.currency!=='USD'||!row.totalAmount.equals(detail.totalAmount)){
      result.unmatched++
      continue
    }
    await prisma.$transaction(async tx=>{
      await recheck(tx)
      const updated=row.sellerId?row:await tx.platformOrder.update({
        where:{id,updatedAt:row.updatedAt,sellerId:null,platformAccountId:shop.id,...key},
        data:{sellerId},select:{updatedAt:true}})
      const filled=await fillMissingAmazonItems(tx,{id,platformOrderId:row.platformOrderId,platformAccountId:shop.id,
        marketplaceId:usMarketplaceId,updatedAt:updated.updatedAt,verifiedSellerId:sellerId,actorId:actor},detail)
      if(!filled)throw Error('订单已变化')
      if(!row.sellerId)await tx.auditLog.create({data:{action:'VERIFY_ORDER_OWNER',entityType:'PlatformOrder',entityId:id,userId:actor}})
    },{isolationLevel:'Serializable'})
    result.filled++
  }
  return result
}

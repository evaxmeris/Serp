import type {Prisma} from '@prisma/client'
import {prisma} from '@/lib/prisma'
import {verifiedSealedConfig} from './config-security'
import {decrypt} from '@/lib/crypto-utils'
import {amazonAdapter} from './adapters/amazon'
import {fillMissingAmazonItems} from './order-detail-fill'

type Review={orderId:string;orderVersion:Date;configId:string;configVersion:Date}

async function resolve(tx:Prisma.TransactionClient,actorId:string,review:Review){
  const role=await tx.userRole.findFirst({where:{userId:actorId,user:{isApproved:true,isActive:true,disabledAt:null},
    role:{isActive:true,OR:[{name:'super-admin'},{permissions:{some:{permission:{isActive:true,code:'order:edit'}}}}]}},
    select:{id:true}})
  if(!role)return null
  const site=await tx.platformSyncConfig.findFirst({where:{id:review.configId,updatedAt:review.configVersion,
    platformCode:'amazon',enabled:true,isSyncing:false}})
  if(!site?.marketplaceId||typeof site.credentials!=='string'||!process.env.ENCRYPTION_KEY)return null
  let credentials
  try{credentials=JSON.parse(decrypt(site.credentials))}catch{return null}
  if(!verifiedSealedConfig(site.credentials,credentials))return null
  const sellerId=credentials?.sellerId
  if(typeof sellerId!=='string'||!sellerId.trim()||sellerId.trim()!==sellerId||
    sellerId===site.marketplaceId||credentials.marketplaceId!==site.marketplaceId)return null
  const target=await tx.platformOrder.findFirst({where:{id:review.orderId,updatedAt:review.orderVersion,
    marketplaceId:site.marketplaceId,sellerId,platformCode:'amazon',platformType:'AMAZON',status:'SHIPPED',
    items:{equals:[]},platformAccount:{userId:actorId,shopId:sellerId,isActive:true,isTest:false,platformType:'AMAZON'}},
    select:{id:true,platformOrderId:true,platformAccountId:true,updatedAt:true}})
  if(!target)return null
  return {target:{...target,actorId,verifiedSellerId:sellerId,marketplaceId:site.marketplaceId},
    config:{id:site.id,platformCode:site.platformCode,enabled:true,syncIntervalMin:site.syncIntervalMin,
      marketplaceId:site.marketplaceId,credentials},sealed:site.credentials}
}

// 仅由已认证服务传入身份。网络请求不占用数据库事务，落库前重新核验权限与配置。
export async function reviewAmazonOrderDetail(actorId:string,review:Review){
  if(!actorId?.trim()||!review.orderId||!review.configId||!(review.orderVersion instanceof Date)||
    !(review.configVersion instanceof Date))return false
  const before=await resolve(prisma,actorId,review)
  if(!before)return false
  const detail=await amazonAdapter.fetchOrderDetail(before.target.platformOrderId,before.config)
  return prisma.$transaction(async tx=>{
    const current=await resolve(tx,actorId,review)
    if(!current||current.sealed!==before.sealed||current.target.platformAccountId!==before.target.platformAccountId)return false
    return fillMissingAmazonItems(tx,current.target,detail)
  },{isolationLevel:'Serializable'})
}

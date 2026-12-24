import type {Prisma} from '@prisma/client'
import type {UnifiedOrder} from './types'
import {mapUnifiedOrderToPlatformOrderUpdate} from './mapper'

// 仅供已完成店铺归属核验的任务调用。禁止用新查询覆盖其他人已经补齐的行或修改订单状态。
type Target={id:string;platformOrderId:string;platformAccountId:string;marketplaceId:string;updatedAt:Date;verifiedSellerId:string;actorId:string}
export async function fillMissingAmazonItems(tx:Prisma.TransactionClient,target:Target,detail:UnifiedOrder){
  // 由服务端授权任务提供已核验卖家，站点占位值不能证明店铺归属。
  const sellerId=target.verifiedSellerId
  if(!sellerId?.trim()||sellerId.trim()!==sellerId||sellerId===target.marketplaceId||!target.actorId?.trim())return false
  if(!target.platformAccountId.trim()||!target.marketplaceId.trim()||detail.platformCode!=='amazon'||
    detail.platformOrderId!==target.platformOrderId||detail.marketplaceId!==target.marketplaceId)
    throw Error('订单账户或站点不符')
  if(!detail.items.length||detail.items.some(i=>!i.sku?.trim()||!Number.isSafeInteger(i.quantity)||i.quantity<=0||
    !Number.isFinite(i.unitPrice)||!Number.isFinite(i.amount)||i.currency!==detail.currency))
    throw Error('明细不完整')
  const items=mapUnifiedOrderToPlatformOrderUpdate(detail,target.marketplaceId).items
  const changed=await tx.platformOrder.updateMany({where:{sellerId,id:target.id,platformOrderId:target.platformOrderId,platformAccountId:target.platformAccountId,marketplaceId:target.marketplaceId,updatedAt:target.updatedAt,platformCode:'amazon',platformType:'AMAZON',
    status:'SHIPPED',currency:detail.currency,items:{equals:[]},
    platformAccount:{shopId:sellerId,isActive:true,isTest:false,platformType:'AMAZON'}},
    data:{items,syncVersion:{increment:1}}})
  if(changed.count!==1)return false
  await tx.auditLog.create({data:{userId:target.actorId,action:'FILL_ORDER_ITEMS',entityType:'PlatformOrder',
    entityId:target.id,details:{itemCount:detail.items.length}}})
  return true
}

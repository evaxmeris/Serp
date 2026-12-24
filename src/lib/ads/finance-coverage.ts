import type {PrismaClient} from '@prisma/client'
import type {amazonAdapter} from '../sync/adapters/amazon'
import {usMarketplaceId} from './bid-market'

type Ledger=Awaited<ReturnType<typeof amazonAdapter.fetchUsFinanceAudit>>

// 每个订单只比较最早一笔入账与下单时间，跨期并不代表金额有误。
export function orderTiming(events:Ledger,orderedAt:Date|null,start:Date){
  if(!orderedAt||!Number.isFinite(+orderedAt)||!events.length)return 'unknown'
  if(events.some(e=>!Number.isFinite(e.postedAt)||e.postedAt<+orderedAt))return 'invalid'
  return orderedAt<start?'prior':'within'
}

// 流水和订单分别计数。同一订单的发货、退款和延迟结算不能重复计作销售。
export async function financeCoverage(db:PrismaClient,rows:Ledger,configuredSeller:string|undefined,start:Date){
  if(!Number.isFinite(+start)||rows.some(r=>!Number.isFinite(r.postedAt)||r.postedAt<+start))throw Error('财务窗口不符')
  const sellers=new Set(rows.map(r=>r.seller))
  const seller=rows[0]?.seller
  if(sellers.size>1||rows.length&&(!seller||seller===usMarketplaceId||configuredSeller&&configuredSeller!==seller))
    throw Error('财务卖家归属冲突')
  const grouped=new Map<string,Ledger>()
  const transactions={total:rows.length,unbalanced:0,noOrder:0,otherReference:0}
  const flow={shipments:0,refunds:0,other:0,deferred:0,released:0,afterDeferral:0,unknown:0}
  const fees={commission:0,fba:0,other:0,nestedMismatch:0}
  for(const row of rows){
    if(row.type==='Shipment')flow.shipments++
    else if(row.type==='Refund')flow.refunds++
    else flow.other++
    if(row.status==='DEFERRED')flow.deferred++
    else if(row.status==='RELEASED')flow.released++
    else if(row.status==='DEFERRED_RELEASED')flow.afterDeferral++
    else flow.unknown++
    for(const field of ['commission','fba','other','nestedMismatch'] as const)
      if(row.fees[field])fees[field]++
    if(!row.balanced)transactions.unbalanced++
    if(!row.orderId)transactions.noOrder++
    else if(!/^\d{3}-\d{7}-\d{7}$/.test(row.orderId))transactions.otherReference++
    else {
      const list=grouped.get(row.orderId)??[]
      list.push(row)
      grouped.set(row.orderId,list)
    }
  }
  const timing={within:0,prior:0,unknown:0,invalid:0}
  const commission={matched:0,different:0,missing:0,excluded:0}
  const orders={total:grouped.size,missing:0,unverified:0,matched:0,missingItems:0}
  const keys=[...grouped.keys()]
  for(let i=0;i<keys.length;i+=1000){
    const batch=keys.slice(i,i+1000)
    const local=await db.platformOrder.findMany({where:{platformCode:'amazon',platformOrderId:{in:batch}},
      select:{platformOrderId:true,orderedAt:true,platformType:true,marketplaceId:true,sellerId:true,currency:true,items:true,commissionFee:true,status:true,
        platformAccount:{select:{accountId:true,shopId:true,isActive:true,isTest:true,platformType:true}}}})
    const indexed=new Map(local.map(r=>[r.platformOrderId,r]))
    for(const id of batch){
      const order=indexed.get(id)
      if(!order){orders.missing++;continue}
      const shop=order.platformAccount
      if(configuredSeller!==seller||order.marketplaceId!==usMarketplaceId||order.sellerId!==seller||
        order.platformType!=='AMAZON'||order.currency!=='USD'||shop.accountId!==usMarketplaceId||
        shop.shopId!==seller||!shop.isActive||shop.isTest||shop.platformType!=='AMAZON'){
        orders.unverified++
        continue
      }
      orders.matched++
      if(!Array.isArray(order.items)||!order.items.length||order.items.some(item=>
        !item||typeof item!=='object'||Array.isArray(item)||typeof item.sku!=='string'||!item.sku.trim()))
        orders.missingItems++
      const events=grouped.get(id)!
      const period=orderTiming(events,order.orderedAt,start)
      timing[period]++
      const entry=events[0]
      const lines=entry.commissionLines
      if(period==='invalid'||period==='unknown'||events.length!==1||entry.type!=='Shipment'||!['RELEASED','DEFERRED_RELEASED'].includes(entry.status)||
        !entry.balanced||entry.fees.nestedMismatch||order.status!=='SHIPPED'||!lines?.length||
        !Array.isArray(order.items)||order.items.length!==lines.length){
        commission.excluded++
        continue
      }
      const signature=(sku:unknown,asin:unknown,qty:unknown)=>JSON.stringify([sku,asin,qty])
      const expected=lines.map(l=>signature(l.sku,l.asin,l.quantity)).sort()
      const actual=order.items.map(item=>item&&typeof item==='object'&&!Array.isArray(item)?
        signature(item.sku,item.platformProductId,item.quantity):'').sort()
      const cents=lines.reduce((sum,l)=>sum+l.cents,0)
      if(!Number.isSafeInteger(cents)||expected.some((v,i)=>v!==actual[i]))commission.excluded++
      else if(order.commissionFee===null)commission.missing++
      else if(order.commissionFee.times(100).equals(cents))commission.matched++
      else commission.different++
    }
  }
  return {transactions,orders,flow,fees,commission,timing}
}

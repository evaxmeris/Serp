import {ownerGrants,ownerCapabilities} from './account-permission'
import {readSealedConfig} from '@/lib/sync/config-security'
import {reviewQuantities,reviewAllocation,adFeeSum,orderAsinReview} from './profit-coverage'
import {snapshotTiming} from './report-timing'
import {orderWindow,pacificOrderWindow} from './live-report'
import {createHash} from 'node:crypto'
import type {PrismaClient} from '@prisma/client'
import {usMarketplaceId} from './bid-market'

const site={platformCode:'amazon',marketplaceId:usMarketplaceId}
export function ownerFingerprint(shop:string,seller:string){
  return createHash('sha256').update(JSON.stringify([usMarketplaceId,shop,seller])).digest('hex')
}

// 站点任务日志没有店铺归属。仅返回能核对到已绑定卖家的镜像时间。
export async function ownerFreshness(db:PrismaClient,userId:string,account:string,now=new Date(),archive?:{startDate:string;endDate:string},expectedVersion?:string,recentWindow=false,products?:{sku:string;asin:string}[]){
  const access=()=>ownerGrants(db,userId,account)
  const grants=await access()
  const {orders,stock,finance,compareStock}=ownerCapabilities(grants)
  if(!orders&&!stock)return null
  async function binding(){
    const ad=await db.adAccount.findFirst({where:{...site,id:account,isActive:true,deletedAt:null,
      marketplace:{is:{code:'US',currency:'USD',isActive:true}}},select:{platformAccountId:true,updatedAt:true}})
    if(!ad?.platformAccountId)return null
    const shops=await db.platformAccount.findMany({where:{accountId:usMarketplaceId,platformType:'AMAZON'},
      select:{id:true,shopId:true,isActive:true,isTest:true,updatedAt:true},take:2})
    const shop=shops[0]
    if(shops.length!==1||!shop.isActive||shop.isTest||shop.id!==ad.platformAccountId||!shop.shopId||shop.shopId===usMarketplaceId)return null
    const proof=await db.auditLog.findFirst({where:{action:'BIND_US_OWNER',entityType:'AdAccount',entityId:account},
      orderBy:[{createdAt:'desc'},{id:'desc'}],select:{details:true}})
    const details=proof?.details as Record<string,unknown>|null
    const ownerKey=ownerFingerprint(shop.id,shop.shopId)
    if(details?.ownerKey!==ownerKey||details.adVersion!==ad.updatedAt.toISOString()||details.shop!==shop.id)return null
    if(typeof details.config!=='string'||!details.config)return null
    const config=await db.platformSyncConfig.findFirst({where:{...site,id:details.config,enabled:true},
      select:{updatedAt:true,credentials:true}})
    if(!config)return null
    const identity=readSealedConfig(config.credentials)
    if(identity?.sellerId!==shop.shopId||identity.marketplaceId!==usMarketplaceId||
      String(identity.region||'na').toLowerCase()!=='na')return null
    return {config:details.config,configVersion:config.updatedAt,orders,stock,ownerKey,shop:shop.id,seller:shop.shopId,version:shop.updatedAt,adVersion:ad.updatedAt}
  }
  const first=await binding()
  if(!first||(archive&&!first.orders)||(expectedVersion!==undefined&&first.adVersion.toISOString()!==expectedVersion))return null
  if(products){
    if(!first.stock||!expectedVersion||products.length>2000)return null
    const skuList=[...new Set(products.map(p=>p.sku).filter(Boolean))]
    const inventory=await db.platformInventorySnapshot.findMany({where:{...site,sku:{in:skuList},
      AND:[{fcDetail:{path:['ownerKey'],equals:first.ownerKey}},{fcDetail:{path:['platformAccountId'],equals:first.shop}}]},
      select:{sku:true,asin:true,availableQty:true,syncedAt:true}})
    const bySku=new Map(inventory.map(r=>[r.sku,r]))
    const productStock=products.map(({sku,asin})=>{
      const record=bySku.get(sku)
      if(!sku||!asin||!/^[A-Z0-9]{10}$/.test(asin))return '标识不完整'
      if(!record)return '无同店快照'
      if(record.asin!==asin)return 'ASIN 未核实'
      const age=now.getTime()-record.syncedAt.getTime()
      if(!Number.isFinite(age)||age<0||!Number.isSafeInteger(record.availableQty)||record.availableQty<0)return '快照异常'
      if(age>86400000)return '快照超过 24 小时'
      return '可售 '+record.availableQty+' 件 · 同步 '+record.syncedAt.toISOString()
    })
    if(JSON.stringify(first)!==JSON.stringify(await binding())||JSON.stringify(grants)!==JSON.stringify(await access()))return null
    return {productStock}
  }
  type WindowCount=import('./report-timing').OrderPeriod
  const result:{productStock?:string[];orderUpdatedAt?:Date|null;stockSyncedAt?:Date|null;
    orderWindow?:WindowCount;previousOrderWindow?:WindowCount}={}
  if(first.orders){
    const where={...site,platformType:'AMAZON' as const,platformAccountId:first.shop,sellerId:first.seller}
    if(!archive)result.orderUpdatedAt=(await db.platformOrder.findFirst({where,orderBy:{updatedAt:'desc'},select:{updatedAt:true}}))?.updatedAt??null
    const current=archive?pacificOrderWindow(archive):orderWindow(now,false,recentWindow),previous=orderWindow(now,true,recentWindow)
    const ownerWhere=where
    const shippedWhere={...ownerWhere,status:'SHIPPED' as const}
    // 全店最近百单只计算交集。按报告期间另取百单，避免近期订单挤掉较早归因期。
    const {recent,windows,asins,stock,platformDates}=await db.$transaction(async tx=>{
      const recent=await tx.platformOrder.findMany({where:shippedWhere,select:{orderedAt:true},
        orderBy:[{orderedAt:{sort:'desc',nulls:'last'}},{id:'desc'}],take:100})
      const readPeriod=async({orderedAt,period}:typeof current)=>{
        const where={...shippedWhere,orderedAt}
        // 与既有利润样本保持同一状态口径。已送达、部分发货单独列出，不混入 SHIPPED。
        const groups=await tx.platformOrder.groupBy({
          by:['status'],where:{...ownerWhere,orderedAt},_count:{_all:true}
        })
        const byStatus=new Map(groups.map(g=>[g.status,g._count._all]))
        const shipped=byStatus.get('SHIPPED')??0
        const otherStatuses={payment:byStatus.get('PENDING_PAYMENT')??0,shipment:byStatus.get('PENDING_SHIPMENT')??0,
          partial:byStatus.get('PARTIAL_SHIPPED')??0,delivered:byStatus.get('DELIVERED')??0,
          cancelled:byStatus.get('CANCELLED')??0,exception:byStatus.get('EXCEPTION')??0,other:0}
        const excluded=groups.reduce((n,g)=>n+g._count._all,0)-shipped
        otherStatuses.other=excluded-Object.values(otherStatuses).reduce((n,count)=>n+count,0)
        const sample=finance&&shipped?await tx.platformOrder.findMany({where,
          select:{id:true,orderedAt:true,items:true,currency:true,
            _count:{select:{profitDetails:{where:{calculation:{status:'COMPLETED'}}}}},
            profitDetails:{where:{platformType:'AMAZON',platformAccountId:first.shop,calculation:{status:'COMPLETED'}},
              select:{calculationId:true,sku:true,quantity:true,currency:true,adFee:true,
                product:{select:{sku:true,status:true,deletedAt:true}}}}},
          orderBy:[{orderedAt:'desc'},{id:'desc'}],take:100}):[]
        const skus=new Set<string>()
        if(compareStock)for(const row of sample){
          for(const item of Array.isArray(row.items)?row.items:[]){
            if(item&&typeof item==='object'&&!Array.isArray(item)&&typeof item.sku==='string'&&item.sku.trim())skus.add(item.sku)
          }
        }
        // 先排查已完成但不能确认归属的订单，剩余订单只统计本店未完成的核算。
        const missing=sample.filter(row=>!row.profitDetails.length)
        const unmatched=missing.filter(row=>!row._count.profitDetails).map(row=>row.id)
        const pending=unmatched.length?await tx.platformOrder.count({where:{
          ...where,id:{in:unmatched},profitDetails:{some:{platformType:'AMAZON',platformAccountId:first.shop,
            calculation:{status:{not:'COMPLETED'}}}}
        }}):0
        const batchGaps={scope:missing.length-unmatched.length,incomplete:pending,absent:unmatched.length-pending}
        // 仅展示 ERP 已入库订单，按美西自然日分组。跨夏令时不能用固定 24 小时截断。
        const days=(Date.parse(period.endDate)-Date.parse(period.startDate))/86400000+1
        const daily=finance&&days>0&&days<=7?await Promise.all(Array.from({length:days},async(_,i)=>{
          const day=new Date(Date.parse(period.startDate)+i*86400000).toISOString().slice(0,10)
          const range=pacificOrderWindow({startDate:day,endDate:day}).orderedAt
          const reviewed=sample.filter(r=>r.orderedAt&&r.orderedAt>=range.gte&&r.orderedAt<range.lt).length
          const local=shipped===sample.length?reviewed:await tx.platformOrder.count({where:{...where,orderedAt:range}})
          return {day,local,reviewed}
        })):undefined
        return {orderedAt,period,shipped,sample,skus,batchGaps,daily,otherStatuses,excluded}
      }
      const windows=await Promise.all((archive?[current]:[current,previous]).map(readPeriod))
      const skus=new Set(windows.flatMap(window=>[...window.skus]))
      const inventory=skus.size?await tx.platformInventorySnapshot.findMany({where:{...site,sku:{in:[...skus]},
        AND:[{fcDetail:{path:['ownerKey'],equals:first.ownerKey}},{fcDetail:{path:['platformAccountId'],equals:first.shop}}]},
        select:{sku:true,asin:true,availableQty:true,syncedAt:true,platformUpdatedAt:true}}):[]
      return {recent,windows,stock:new Map(inventory.map(r=>[r.sku,r])),platformDates:new Map(inventory.map(r=>[r.sku,r.platformUpdatedAt])),asins:new Map(inventory.map(r=>[r.sku,r.asin]))}
    },{isolationLevel:'RepeatableRead'})
    function summarize({period,orderedAt,shipped,sample,skus,batchGaps,daily,otherStatuses,excluded:excludedCount}:typeof windows[number]){
      const sampled=recent.filter(r=>r.orderedAt&&r.orderedAt>=orderedAt.gte&&r.orderedAt<orderedAt.lt).length
      const counts={...period,shipped,sampled,...(excludedCount?{otherStatuses}:{})}
      if(!finance)return counts
      const asinReview={matched:0,different:0,unknown:0}
      // 同一 SKU 在任一订单行出现冲突或缺少 ASIN 时，整个窗口排除该 SKU。
      const availability={positive:0,zero:0,unverified:0}
      const stockIssues={identity:0,expired:0,invalid:0}
      const conflicts=new Set<string>(),incomplete=new Set<string>()
      const identityReasons={missing:0,conflict:0,incomplete:0}
      for(const row of sample)for(const item of Array.isArray(row.items)?row.items:[]){
        if(item&&typeof item==='object'&&!Array.isArray(item)&&typeof item.sku==='string'){
          const status=orderAsinReview([item],asins)
          if(status==='different')conflicts.add(item.sku)
          else if(status!=='matched')incomplete.add(item.sku)
        }
      }
      const confirmedStock=new Set<string>()
      for(const sku of skus){
        const entry=stock.get(sku)
        const age=entry?now.getTime()-entry.syncedAt.getTime():NaN
        if(!entry||conflicts.has(sku)||incomplete.has(sku)){
          stockIssues.identity++
          if(!entry)identityReasons.missing++
          else if(conflicts.has(sku))identityReasons.conflict++
          else identityReasons.incomplete++
        }
        else if(!Number.isFinite(age)||age<0||!Number.isSafeInteger(entry.availableQty)||entry.availableQty<0)stockIssues.invalid++
        else if(age>86400000)stockIssues.expired++
        else{
          confirmedStock.add(sku)
          if(entry.availableQty===0)availability.zero++
          else availability.positive++
        }
      }
      availability.unverified=stockIssues.identity+stockIssues.expired+stockIssues.invalid
      const asinGaps={order:0,noStock:0,invalidStock:0}
      if(compareStock)for(const row of sample){
        const state=orderAsinReview(row.items,asins)
        if(state==='matched'||state==='different')asinReview[state]++
        else{asinReview.unknown++;asinGaps[state]++}
      }
      const batches={missing:0,single:0,multiple:0,quantityMatched:0}
      const quantityIssues={scope:0,unexpected:0,unknown:0,missing:0,different:0}
      let zeroStockOrders=0,zeroStockFees:ReturnType<typeof adFeeSum>=null
      let corroborated:ReturnType<typeof adFeeSum>=null,stockOrders=0
      let allocated:ReturnType<typeof adFeeSum>=null
      const allocationIssues={productMismatch:0,productUnknown:0,currency:0,invalid:0,negative:0}
      const allocation={missing:0,review:0,zero:0,positive:0}
      for(const row of sample){
        const size=new Set(row.profitDetails.map(d=>d.calculationId)).size
        if(size===1&&row._count.profitDetails!==row.profitDetails.length)quantityIssues.scope++
        else if(size===1){
          const {counts,unexpected}=reviewQuantities(row.items,row.profitDetails)
          if(counts.matched>0&&!counts.missing&&!counts.different&&!counts.unknown){
            batches.quantityMatched++
            // 数量匹配不能证明利润行关联的商品正确。拆行中任何一行不符都排除整单。
            const mismatch=row.profitDetails.some(d=>d.product&&d.product.sku!==d.sku)
            const unknown=row.profitDetails.some(d=>!d.product||d.product.status!=='ACTIVE'||d.product.deletedAt!==null)
            const result=mismatch||unknown?
              {status:'review',reason:mismatch?'productMismatch':'productUnknown',amount:null} as const:
              reviewAllocation(row.currency,row.profitDetails)
            allocation[result.status]++
            if(result.status==='review')allocationIssues[result.reason]++
            if(result.amount){
              allocated=allocated===null?result.amount:allocated.plus(result.amount)
              if(compareStock&&row.profitDetails.every(d=>d.sku&&confirmedStock.has(d.sku))){
                stockOrders++
                // 多行订单只计一次。整单分摊不能视为某个缺货 SKU 的广告花费。
                if(row.profitDetails.some(d=>d.sku&&stock.get(d.sku)?.availableQty===0)){
                  zeroStockOrders++
                  zeroStockFees=zeroStockFees===null?result.amount:zeroStockFees.plus(result.amount)
                }
                corroborated=corroborated===null?result.amount:corroborated.plus(result.amount)
              }
            }
          }else if(counts.unknown>unexpected)quantityIssues.unknown++
          else if(unexpected)quantityIssues.unexpected++
          else if(counts.missing)quantityIssues.missing++
          else if(counts.different)quantityIssues.different++
          else quantityIssues.unknown++
        }
        batches[size===0?'missing':size===1?'single':'multiple']++
      }
      return {...counts,periodSampled:sample.length,batches,daily,
        ...(batches.missing?{batchGaps}:{}),
        ...(skus.size?{availability,stockIssues,identityReasons,snapshotTiming:snapshotTiming(skus,platformDates,period,now)}:{}),
        ...(compareStock&&sample.length?{asinReview}:{}),
        ...(asinReview.unknown?{asinGaps}:{}),
        ...(allocation.review?{allocationIssues}:{}),
        ...(compareStock&&allocated!==null?{stockAllocation:{
          orders:stockOrders,usd:corroborated?.toFixed(2)??null,
          ...(stockOrders?{zeroStockOrders,zeroStockUsd:zeroStockFees?.toFixed(2)??null}:{})
        }}:{}),
        ...(allocated!==null?{allocatedUsd:allocated.toFixed(2)}:{}),
        ...(batches.single>batches.quantityMatched?{quantityIssues}:{}),
        ...(batches.quantityMatched?{allocation}:{})
      }
    }
    result.orderWindow=summarize(windows[0])
    if(!archive)result.previousOrderWindow=summarize(windows[1])
  }
  if(!archive&&first.stock)result.stockSyncedAt=(await db.platformInventorySnapshot.findFirst({where:{...site,
    AND:[{fcDetail:{path:['ownerKey'],equals:first.ownerKey}},{fcDetail:{path:['platformAccountId'],equals:first.shop}}]},
    orderBy:{syncedAt:'desc'},select:{syncedAt:true}}))?.syncedAt??null
  if(JSON.stringify(first)!==JSON.stringify(await binding()))return null
  return JSON.stringify(grants)===JSON.stringify(await access())?result:null
}

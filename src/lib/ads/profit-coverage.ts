import type {Prisma,PrismaClient} from '@prisma/client'

// 成本主档仅代表现有参考价，不能证明历史批次成本。可空费用为 null 时不可按零处理。
export async function profitCoverage(db:PrismaClient,marketplaceId:string,seller:string|undefined,stock:{sku:string;asin?:string|null;fnsku?:string|null}[]){
  const unique=stock.map(r=>r.sku)
  if(new Set(unique).size!==unique.length)throw Error('库存 SKU 重复')
  const ledger=await db.overseasInventory.findMany({
    where:{sku:{in:unique},warehouse:{isActive:true,type:'FBA',country:{in:['US','USA','美国','United States']}},
      product:{deletedAt:null,status:'ACTIVE'}},
    select:{sku:true,fnsku:true,asin:true,productId:true,costPerUnit:true}})
  const candidates={matched:0,unresolved:0,positiveCost:0}
  const ledgerBySku=new Map<string,typeof ledger>()
  for(const row of ledger){
    const group=ledgerBySku.get(row.sku)??[]
    group.push(row)
    ledgerBySku.set(row.sku,group)
  }
  const products=await db.product.findMany({where:{sku:{in:unique},deletedAt:null,status:'ACTIVE'},
    select:{id:true,sku:true,currency:true,costPrice:true}})
  const bySku=new Map(products.map(p=>[p.sku,p]))
  const catalog={total:unique.length,noProduct:0,noCost:0,foreignCurrency:0,referenceUsd:0}
  // 运营只需核对缺口，不返回成本金额和内部商品编号。
  const skuChecks=stock.map(({sku,asin,fnsku})=>{
    const p=bySku.get(sku)
    const source=!p?'noProduct':!p.costPrice.greaterThan(0)?'noCost':p.currency!=='USD'?'foreignCurrency':'referenceUsd'
    catalog[source]++
    const matches=ledgerBySku.get(sku)
    let ledgerStatus='无台账'
    if(matches){
      if(!asin||!fnsku||new Set(matches.map(r=>r.productId)).size!==1||
        matches.some(r=>r.asin!==asin||r.fnsku!==fnsku||(p&&r.productId!==p.id))){
        candidates.unresolved++
        ledgerStatus='台账映射冲突'
      }else{
        candidates.matched++
        const positive=matches.every(r=>r.costPerUnit?.greaterThan(0))
        if(positive)candidates.positiveCost++
        ledgerStatus=positive?'有台账成本':'缺台账成本'
      }
    }
    const cost={noProduct:'未匹配商品',noCost:'缺参考成本',foreignCurrency:'成本需换汇',referenceUsd:'有美元参考价'}[source]
    return {sku,cost,ledgerStatus}
  })
  // 在截取最近 100 单前限定卖家，其他店铺的同名 SKU 不参与对账。
  const readOwners=()=>db.platformAccount.findMany({
    where:{accountId:marketplaceId,platformType:'AMAZON'},take:2,
    select:{id:true,shopId:true,isActive:true,isTest:true,updatedAt:true}})
  const owners=seller&&seller!==marketplaceId?await readOwners():[]
  const owner=owners.length===1&&owners[0].isActive&&!owners[0].isTest&&owners[0].shopId===seller?owners[0]:null
  const rows=!owner?[]:await db.platformOrder.findMany({
    where:{platformCode:'amazon',platformType:'AMAZON',marketplaceId,status:'SHIPPED',
      platformAccountId:owner.id,sellerId:seller,
      platformAccount:{accountId:marketplaceId,shopId:seller,updatedAt:owner.updatedAt,isActive:true,isTest:false,platformType:'AMAZON'}},
    select:{orderedAt:true,totalAmount:true,subtotal:true,items:true,currency:true,sellerId:true,platformAccountId:true,platformAccount:{select:{shopId:true}},
      platformFee:true,commissionFee:true,profitDetails:{where:{calculation:{status:'COMPLETED'}},select:{calculationId:true,platformAccountId:true,sku:true,productId:true,platformType:true,
        salesAmount:true,totalIncome:true,productCost:true,quantity:true,currency:true,platformFee:true,adFee:true,calculation:{select:{status:true}}}}},
    orderBy:[{orderedAt:{sort:'desc',nulls:'last'}},{id:'desc'}],take:100})
  const pacific=new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit'})
  const dates=rows.flatMap(row=>row.orderedAt?[pacific.format(row.orderedAt)]:[])
  const period={start:dates.at(-1)??null,end:dates[0]??null,undated:rows.length-dates.length}
  const orders={total:rows.length,period,unbound:0,missingHeaderFees:0,noCompletedDetail:0,unverifiedDetails:0}
  const reasonCounts=new Map<string,number>()
  const byStock=new Map<string,Set<string>>()
  const live=new Map(stock.map(r=>[r.sku,r.asin]))
  const quantities={matched:0,different:0,missing:0,unknown:0}
  const adExclusions={scope:0,currency:0,quantity:0,identity:0,product:0}
  const adReview={negative:0,invalid:0,currency:0}
  const adBatches={missing:0,zero:0,positive:0,review:0,excluded:0}
  const adAllocation={invalid:0,missing:0,zero:0,positive:0,negative:0,same:0,changed:0,unknown:0}
  const amounts=()=>({equal:0,different:0,excluded:0})
  const revenueChecks={sales:amounts(),income:amounts()}
  const feeChecks={platformOnly:0,withCommission:0,both:0,neither:0,excluded:0}
  const overlap={orders:0,orderSkus:0}
  let completed=0
  for(const row of rows){
    const bound=!!seller&&seller!==marketplaceId&&row.sellerId===seller&&row.platformAccount.shopId===seller
    if(!bound)orders.unbound++
    if(row.platformFee==null||row.commissionFee==null)orders.missingHeaderFees++
    const details=row.profitDetails.filter(p=>p.calculation.status==='COMPLETED')
    const qty=reviewQuantities(row.items,details.filter(p=>bound&&p.platformAccountId===row.platformAccountId&&p.platformType==='AMAZON'))
    if(!qty.states.size)orders.noCompletedDetail++
    for(const key of Object.keys(quantities) as (keyof typeof quantities)[])quantities[key]+=qty.counts[key]
    if(qty.repeated.size){
      overlap.orders++
      overlap.orderSkus+=qty.repeated.size
    }
    const matchedItems=new Map<string,boolean>()
    for(const item of Array.isArray(row.items)?row.items:[]){
      if(!item||typeof item!=='object'||Array.isArray(item)||typeof item.sku!=='string')continue
      const asin=live.get(item.sku)
      matchedItems.set(item.sku,matchedItems.get(item.sku)!==false&&!!asin&&
        /^[A-Z0-9]{10}$/.test(asin)&&item.platformProductId===asin)
    }
    // 订单报表把佣金计入平台费，但利润明细没有独立佣金字段。按两种口径试算。
    const feeGroups=new Map<string,typeof details>()
    for(const p of details){
      const group=feeGroups.get(p.calculationId)??[]
      group.push(p)
      feeGroups.set(p.calculationId,group)
    }
    const adVersions=new Map<string,(Prisma.Decimal|null)[]>()
    const differences=new Set<string>()
    const salesMismatch=new Set<string>(),incomeMismatch=new Set<string>()
    for(const [id,group] of feeGroups){
      const batch=qty.states.get(id)
      // 一个未参与批次只记录首个阻塞原因，优先排查店铺归属。
      const exclusion=!bound||group.some(p=>p.platformAccountId!==row.platformAccountId||p.platformType!=='AMAZON')?'scope':
        row.currency!=='USD'||group.some(p=>p.currency!=='USD')?'currency':
        !batch||!batch.size||[...batch.values()].some(v=>v!=='matched')?'quantity':
        group.some(p=>!p.sku||!matchedItems.get(p.sku))?'identity':
        group.some(p=>!p.sku||!p.productId||bySku.get(p.sku)?.id!==p.productId)?'product':null
      if(exclusion)adExclusions[exclusion]++
      const eligible=exclusion===null
      // 按完整订单批次分类，避免同批拆行或重复核算被当作独立订单。
      if(!eligible)adBatches.excluded++
      else{
        const allocation=reviewAllocation(row.currency,group)
        adBatches[allocation.status]++
        if(allocation.status==='review')adReview[allocation.reason]++
      }
      const feesBySku=new Map<string,(Prisma.Decimal|null)[]>()
      for(const line of group){
        if(!line.sku||!qty.repeated.has(line.sku))continue
        const fees=feesBySku.get(line.sku)??[]
        fees.push(line.adFee)
        feesBySku.set(line.sku,fees)
      }
      for(const [sku,fees] of feesBySku){
        const versions=adVersions.get(sku)??[]
        versions.push(eligible?adFeeSum(fees):null)
        adVersions.set(sku,versions)
      }
      // 订单小计与商品销售额、订单总额与总收入分别核对，不混用两种口径。
      const sales=eligible?compareRevenue(row.subtotal,group.map(p=>p.salesAmount)):'excluded'
      const income=eligible?compareRevenue(row.totalAmount,group.map(p=>p.totalIncome)):'excluded'
      revenueChecks.sales[sales]++
      revenueChecks.income[income]++
      if(sales==='different')salesMismatch.add(id)
      if(income==='different')incomeMismatch.add(id)
      const result=eligible?compareBatchFees(row.platformFee,row.commissionFee,group.map(p=>p.platformFee)):'excluded'
      feeChecks[result]++
      if(result==='neither')differences.add(id)
    }
    const changed=new Set<string>()
    for(const [sku,versions] of adVersions){
      const first=versions[0]
      if(!first||versions.length<2||versions.some(v=>!v))adAllocation.unknown++
      else if(versions.every(v=>v?.equals(first)))adAllocation.same++
      else{adAllocation.changed++;changed.add(sku)}
    }
    // 整单没有本账户核算批次时，批次循环无法发现缺口。仅依据已绑定订单及一致的库存标识定位。
    if(bound&&!qty.states.size){
      for(const [sku,matched] of matchedItems){
        if(!matched)continue
        const issues=byStock.get(sku)??new Set<string>()
        issues.add('订单无本账户已完成利润明细')
        byStock.set(sku,issues)
      }
    }
    // 缺行没有对应利润明细，独立标注，不增加待核对明细行数。
    for(const batch of qty.states.values())for(const [sku,state] of batch){
      if(state!=='missing'||!matchedItems.get(sku))continue
      const issues=byStock.get(sku)??new Set<string>()
      issues.add('批次缺利润行')
      byStock.set(sku,issues)
    }
    for(const p of details){
      completed++
      const issues:string[]=[]
      const accountMatches=bound&&p.platformAccountId===row.platformAccountId&&p.platformType==='AMAZON'
      if(!bound)issues.push('卖家未核实')
      if(p.platformAccountId!==row.platformAccountId||p.platformType!=='AMAZON')issues.push('利润明细账户或平台不符')
      if(!p.sku||!live.has(p.sku))issues.push('未匹配平台库存')
      else if(!bySku.has(p.sku))issues.push('未匹配商品主档')
      else if(!p.productId||bySku.get(p.sku)?.id!==p.productId)issues.push('商品编号未核实')
      const itemMatches=!!p.sku&&matchedItems.get(p.sku)===true
      if(!itemMatches)issues.push('订单商品未核实')
      if(p.currency!=='USD'||row.currency!=='USD')issues.push('币种非美元')
      if(p.quantity<=0)issues.push('数量异常')
      const quantity=accountMatches?qty.states.get(p.calculationId)?.get(p.sku??''):undefined
      if(accountMatches&&p.sku&&qty.repeated.has(p.sku))issues.push('多个核算批次')
      if(differences.has(p.calculationId))issues.push('批次平台费待核对')
      if(salesMismatch.has(p.calculationId))issues.push('所在批次销售额与订单小计不符')
      if(incomeMismatch.has(p.calculationId))issues.push('所在批次收入与订单总额不符')
      if(quantity==='different')issues.push('批次与订单数量不符')
      if(quantity==='unknown')issues.push(p.sku&&qty.unexpectedByBatch.get(p.calculationId)?.has(p.sku)?'利润 SKU 未出现在订单中':'批次数量无法核对')
      if(!p.productCost.greaterThan(0))issues.push('缺有效商品成本')
      if(p.platformFee==null)issues.push('缺平台费')
      if([row.platformFee,row.commissionFee,p.platformFee].some(v=>v?.isNegative()))issues.push('费用方向待核对')
      const feeState=adLineState(p.adFee)
      adAllocation[feeState]++
      if(feeState==='missing')issues.push('缺广告费分摊')
      if(feeState==='negative')issues.push('广告费方向待核对')
      if(feeState==='invalid')issues.push('广告费金额格式异常')
      if(accountMatches&&p.sku&&changed.has(p.sku))issues.push('跨批次广告费不一致')
      if(row.platformFee==null||row.commissionFee==null)issues.push('订单费用不完整')
      if(!issues.length)continue
      orders.unverifiedDetails++
      for(const issue of issues)reasonCounts.set(issue,(reasonCounts.get(issue)??0)+1)
      // 卖家或账户未核实的明细仅计数，不按同名 SKU 拼接。
      if(accountMatches&&itemMatches&&p.sku){
        const set=byStock.get(p.sku)??new Set<string>()
        for(const issue of issues)set.add(issue)
        byStock.set(p.sku,set)
      }
    }
  }
  const detailReview={completed,quantities,overlap,feeChecks,revenueChecks,adAllocation,adBatches,adExclusions,adReview,reasons:Array.from(reasonCounts,([reason,count])=>({reason,count})),
    affected:Array.from(byStock,([sku,issues])=>({sku,issues:[...issues]}))}
  if(owner&&JSON.stringify(owners)!==JSON.stringify(await readOwners()))throw Error('店铺归属已变化')
  const sample=owner?rows.map(({items,platformAccountId,profitDetails})=>({items,platformAccountId,
    profitDetails:profitDetails.filter(p=>p.calculation.status==='COMPLETED').map(p=>({
      sku:p.sku,platformAccountId:p.platformType==='AMAZON'?p.platformAccountId:null}))})):null
  return {sample,coverage:{catalog,orders,candidates,skuChecks,detailReview}}
}

// 只接收同一订单、已核实账户的已完成明细。拆行相加，不跨核算批次相加。
export function reviewQuantities(items:unknown,details:{calculationId:string;sku:string|null;quantity:number}[]){
  const ordered=new Map<string,number>()
  const batches=new Map<string,Map<string,number>>()
  const add=(map:Map<string,number>,sku:string,value:unknown)=>{
    const sum=typeof value==='number'&&Number.isSafeInteger(value)&&value>0?(map.get(sku)??0)+value:NaN
    map.set(sku,Number.isSafeInteger(sum)?sum:NaN)
  }
  let complete=Array.isArray(items)&&items.length>0
  for(const item of Array.isArray(items)?items:[]){
    if(typeof item?.sku!=='string'||!item.sku.trim()){complete=false;continue}
    add(ordered,item.sku,item.quantity)
  }
  for(const detail of details){
    const batch=batches.get(detail.calculationId)??new Map<string,number>()
    add(batch,detail.sku?.trim()?detail.sku:'',detail.quantity)
    batches.set(detail.calculationId,batch)
  }
  const counts={matched:0,different:0,missing:0,unknown:0}
  const unexpectedByBatch=new Map<string,Set<string>>()
  let unexpected=0
  const states=new Map<string,Map<string,keyof typeof counts>>()
  for(const [id,batch] of batches){
    const results=new Map<string,keyof typeof counts>()
    for(const sku of new Set([...ordered.keys(),...batch.keys()])){
      const actual=batch.get(sku),expected=ordered.get(sku)
      const state=!complete||!Number.isSafeInteger(expected)||batch.has('')?'unknown':
        actual===undefined?'missing':!Number.isSafeInteger(actual)?'unknown':actual===expected?'matched':'different'
      if(complete&&!batch.has('')&&!ordered.has(sku)&&Number.isSafeInteger(actual)){
        const extra=unexpectedByBatch.get(id)??new Set<string>()
        extra.add(sku)
        unexpectedByBatch.set(id,extra)
        unexpected++
      }
      counts[state]++
      results.set(sku,state)
    }
    states.set(id,results)
  }
  // 同批拆行只计一次。只比较实际出现的 SKU，不把缺行当成重算。
  const seen=new Set<string>(),repeated=new Set<string>()
  for(const batch of batches.values())for(const sku of batch.keys()){
    if(!sku)continue
    if(seen.has(sku))repeated.add(sku)
    seen.add(sku)
  }
  return {counts,states,repeated,unexpected,unexpectedByBatch}
}

// 仅描述金额相等关系。保留 Decimal 精度，不以缺失字段推算零费用。
export function compareBatchFees(platform:Prisma.Decimal|null,commission:Prisma.Decimal|null,lines:(Prisma.Decimal|null)[]){
  const valid=(value:Prisma.Decimal|null):value is Prisma.Decimal=>
    value!=null&&value.isFinite()&&!value.isNegative()&&value.decimalPlaces()<=2
  if(!valid(platform)||!valid(commission)||!lines.length||!lines.every(valid))return 'excluded'
  const sum=lines.reduce((total,amount)=>total.plus(amount))
  const base=sum.equals(platform),combined=sum.equals(platform.plus(commission))
  return base&&combined?'both':base?'platformOnly':combined?'withCommission':'neither'
}

// 只在同一核算版本内汇总一个订单 SKU 的拆行。负数需先确认冲销方向。
function nonnegativeSum(lines:(Prisma.Decimal|null)[]){
  if(!lines.length)return null
  let sum:Prisma.Decimal|null=null
  for(const amount of lines){
    if(amount===null||!amount.isFinite()||amount.isNegative()||amount.decimalPlaces()>2)return null
    sum=sum===null?amount:sum.plus(amount)
  }
  return sum
}

export const adFeeSum=nonnegativeSum

export function compareRevenue(header:Prisma.Decimal|null,lines:Prisma.Decimal[]){
  if(!header||!header.isFinite()||header.isNegative()||header.decimalPlaces()>2)return 'excluded'
  const sum=nonnegativeSum(lines)
  return !sum?'excluded':sum.equals(header)?'equal':'different'
}

// 每单只列一个优先排查原因。币种、异常金额、负数优先于缺失，不能用正负抵消推断零费用。
export function adLineState(value:Prisma.Decimal|null){
  if(value==null)return 'missing'
  if(!value.isFinite()||value.decimalPlaces()>2)return 'invalid'
  if(value.isNegative())return 'negative'
  return value.isZero()?'zero':'positive'
}
type AllocationLine={currency:string;adFee:Prisma.Decimal|null}
export function reviewAllocation(currency:string|null,lines:AllocationLine[]){
  const review=(reason:'currency'|'invalid'|'negative')=>({status:'review',reason,amount:null} as const)
  if(currency!=='USD'||lines.some(line=>line.currency!=='USD'))return review('currency')
  if(!lines.length||lines.some(line=>adLineState(line.adFee)==='invalid'))return review('invalid')
  if(lines.some(line=>adLineState(line.adFee)==='negative'))return review('negative')
  const amount=adFeeSum(lines.map(line=>line.adFee))
  if(!amount)return {status:'missing',amount:null} as const
  return {status:amount.isZero()?'zero':'positive',amount} as const
}
export function allocationStatus(currency:string|null,lines:AllocationLine[]){
  return reviewAllocation(currency,lines).status
}

// 当前库存快照只能用来提示商品编码差异，不能反推下单时库存。
export function orderAsinReview(items:unknown,stock:ReadonlyMap<string,string|null>){
  if(!Array.isArray(items)||!items.length)return 'order'
  let incomplete=false,noStock=false,invalidStock=false
  const valid=(v:unknown)=>typeof v==='string'&&/^[A-Z0-9]{10}$/.test(v)
  for(const item of items){
    const sku=item?.sku,asin=item?.platformProductId
    if(typeof sku!=='string'||!sku.trim()||!valid(asin)){incomplete=true;continue}
    if(!stock.has(sku)){noStock=true;continue}
    const expected=stock.get(sku)
    if(!valid(expected)){invalidStock=true;continue}
    if(expected!==asin)return 'different'
  }
  return incomplete?'order':noStock?'noStock':invalidStock?'invalidStock':'matched'
}
export function orderAsinStatus(items:unknown,stock:ReadonlyMap<string,string|null>){
  const status=orderAsinReview(items,stock)
  return status==='different'||status==='matched'?status:'unknown'
}

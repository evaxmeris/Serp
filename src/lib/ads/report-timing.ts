type Period={startDate:string;endDate:string}
const pacific=new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit'})

export function archiveDayLabel(now:Date,previous:boolean){
  const today=pacific.format(now)
  return previous?new Date(Date.parse(today)-86400000).toISOString().slice(0,10):today
}

// 订单是本地记录更新时间，库存是快照时间，两者均不证明覆盖了整段报告。
export function mirrorTiming(time:string|null|undefined,period?:Period){
  if(time===undefined||!period)return null
  if(!time||!Number.isFinite(Date.parse(time)))return 'missing'
  const date=pacific.format(new Date(time))
  return date<period.startDate?'before':date>period.endDate?'after':'during'
}

export type OrderPeriod=Period&{
  shipped:number;sampled:number;periodSampled?:number
  otherStatuses?:{payment:number;shipment:number;partial:number;delivered:number;cancelled:number;exception:number;other:number}
  daily?:{day:string;local:number;reviewed:number}[]
  quantityIssues?:{scope:number;unexpected:number;unknown:number;missing:number;different:number}
  snapshotTiming?:ReturnType<typeof snapshotTiming>
  identityReasons?:{missing:number;conflict:number;incomplete:number}
  stockIssues?:{identity:number;expired:number;invalid:number}
  canInspectSite?:boolean
  availability?:{positive:number;zero:number;unverified:number}
  asinGaps?:{order:number;noStock:number;invalidStock:number}
  asinReview?:{matched:number;different:number;unknown:number}
  allocationIssues?:{productMismatch:number;productUnknown:number;currency:number;invalid:number;negative:number}
  stockAllocation?:{orders:number;usd:string|null;zeroStockOrders?:number;zeroStockUsd?:string|null}
  allocatedUsd?:string
  allocation?:{missing:number;review:number;zero:number;positive:number}
  batchGaps?:{scope:number;incomplete:number;absent:number}
  batches?:{missing:number;single:number;multiple:number;quantityMatched:number}
}

// 使用已经确定的美西日历日期，跨夏令时也按自然日回退。
export function precedingWeek(period:Period){
  const shift=(day:string)=>new Date(Date.parse(day)-7*86400000).toISOString().slice(0,10)
  return {startDate:shift(period.startDate),endDate:shift(period.endDate)}
}

// 统计样本实际涉及的唯一 SKU，不能用本地同步时间代替平台最后更新时间。
export function snapshotTiming(skus:Iterable<string>,snapshots:ReadonlyMap<string,Date|null>,period:Period,now:Date){
  const counts={before:0,during:0,after:0,missing:0,unavailable:0}
  for(const sku of new Set(skus)){
    if(!snapshots.has(sku)){counts.unavailable++;continue}
    const stamp=snapshots.get(sku)
    if(!stamp||!Number.isFinite(+stamp)||stamp>now){counts.missing++;continue}
    counts[mirrorTiming(stamp.toISOString(),period)??'missing']++
  }
  return counts
}

export function orderSampleLabel(period:Period,data?:OrderPeriod){
  if(!data||period.startDate!==data.startDate||period.endDate!==data.endDate||
    !Number.isSafeInteger(data.shipped)||data.shipped<0||!Number.isSafeInteger(data.sampled)||
    data.sampled<0||data.sampled>Math.min(100,data.shipped))return '同期发货样本未核实'
  const count=data.periodSampled
  const base='ERP 同期已发货 '+data.shipped+' 单，全店最近百单中有 '+data.sampled+' 单落在同期'
  if(count===undefined)return base+'，期间利润样本未核实'
  if(!Number.isSafeInteger(count)||count<0||count>Math.min(100,data.shipped))return '同期发货样本未核实'
  return base+'；期间利润抽样 '+count+' 单，未抽到 '+(data.shipped-count)+' 单'
}

// 仅核对店铺订单样本，不能据此判断具体搜索词归属的商品或毛利。
export function operatingChecks(period:Period,data?:OrderPeriod){
  const notes:string[]=[]
  if(!data||period.startDate!==data.startDate||period.endDate!==data.endDate||
    !Number.isSafeInteger(data.shipped)||!Number.isSafeInteger(data.sampled)||data.sampled<0||data.sampled>Math.min(data.shipped,100))
    return ['核对同店同期订单及查看权限']
  const sample=data.periodSampled
  if(sample===undefined)return ['核对期间利润样本及财务查看权限','补查同店 FBA 快照']
  if(!Number.isSafeInteger(sample)||sample<=0||sample>Math.min(data.shipped,100))return ['无可核对的发货样本，请先核对订单同步与状态']
  if(sample<data.shipped)notes.push('核对抽样未覆盖的订单')
  const stock=data.availability
  const valid=(n:number)=>Number.isSafeInteger(n)&&n>=0
  if(!stock||![stock.positive,stock.zero,stock.unverified].every(valid)||stock.positive+stock.zero+stock.unverified===0)
    notes.push('补查同店 FBA 快照')
  else{
    if(stock.zero)notes.push('样本含零库存 SKU '+stock.zero+' 个（去重），核对当前推广商品')
    if(stock.unverified)notes.push('未核实库存的 SKU '+stock.unverified+' 个（去重），核对 SKU、ASIN 和库存更新时间')
  }
  const matched=data.batches?.quantityMatched
  if(matched!==sample)notes.push('核对利润批次及商品数量'+(matched!==undefined&&valid(matched)&&matched<sample?'，未通过 '+(sample-matched)+' 单':''))
  const fee=data.allocation
  if(fee){
    if(matched===undefined||!valid(matched)||matched>sample||
      ![fee.missing,fee.review,fee.zero,fee.positive].every(valid)||
      fee.missing+fee.review+fee.zero+fee.positive!==matched){
      notes.push('广告费分摊统计不完整或与数量核对单数不符，请复查')
    }else{
      if(fee.missing||fee.review)notes.push('复查广告费分摊，缺失 '+fee.missing+' 单，异常 '+fee.review+' 单')
      if(fee.zero)notes.push('有 '+fee.zero+' 单广告费分摊为零，请核对分摊依据，不能据此认定没有广告花费')
      const issues=data.allocationIssues
      if(fee.review&&issues){
        const reasons=[['商品 SKU 不符',issues.productMismatch],['未关联或停用',issues.productUnknown],
          ['币种异常',issues.currency],['金额格式异常',issues.invalid],['负数待核对',issues.negative]] as const
        if(reasons.every(([,n])=>valid(n))&&reasons.reduce((sum,[,n])=>sum+n,0)===fee.review)
          notes.push('异常原因（每单一项）：'+reasons.filter(([,n])=>n).map(([label,n])=>label+' '+n+' 单').join('，'))
        else notes.push('异常原因与分摊异常单数不符，请复查')
      }
    }
  }
  if(!data.allocation&&data.batches?.quantityMatched)notes.push('核对广告费分摊资料')
  return notes
}

export function productReview(products:readonly {sku?:string|null;asin?:string|null}[]|null|undefined,stock?:ReadonlyMap<string,string>){
  if(!products)return '推广商品未核验，请先按广告组核对推广商品和成交 SKU，暂无法判断利润或库存'
  if(!products.length)return '未找到启用或暂停的推广商品，请核对历史投放和商品状态，暂无法判断利润或库存'
  const keys=new Set(products.map(p=>JSON.stringify([p.sku,p.asin])))
  const notes=[keys.size>1?'多商品组须逐项核对成交 SKU，不按搜索词均摊销售额或广告费':'核对成交 SKU 与推广商品是否一致']
  const evidence=[...keys].map(key=>stock?.get(key)??'')
  if(products.some(p=>!p.sku||!p.asin)||evidence.some(s=>s==='标识不完整'||s==='ASIN 未核实'))
    notes.push('核对卖家 SKU 与 ASIN 映射，勿套用其他商品库存')
  if(evidence.includes('无同店快照'))notes.push('核对店铺绑定和 FBA 同步记录')
  if(evidence.some(s=>s==='快照异常'||s==='快照超过 24 小时'))notes.push('检查同步时间与数量并更新快照')
  if(evidence.some(s=>s.startsWith('可售 0 件')))notes.push('存在零库存商品，先核对补货与启用状态')
  if(evidence.some(s=>!/^可售 [0-9]+ 件/.test(s)))notes.push('补查未核实的同店 FBA 库存')
  notes.push('核对同期订单成本、平台费用与广告费分摊后再判断利润')
  return notes.join('；')
}

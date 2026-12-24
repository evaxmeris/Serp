import type {UnifiedInventorySnapshot} from '../sync/types'

type Row=Pick<UnifiedInventorySnapshot,'sku'|'asin'|'fnsku'|'availableQty'|'reservedQty'|'inboundQty'>

// 数量仅在同 SKU、ASIN 一致且 FNSKU 无冲突时比较，不据此判断店铺归属。
export function inventoryDiff(local:Row[],live:Row[]){
  function index(rows:Row[]){
    const result=new Map<string,Row>()
    for(const r of rows){
      if(!r.sku?.trim()||result.has(r.sku)||![r.availableQty,r.reservedQty,r.inboundQty].every(n=>Number.isSafeInteger(n)&&n>=0))
        throw Error('库存标识重复或数量异常')
      result.set(r.sku,r)
    }
    return result
  }
  const before=index(local),now=index(live)
  const qty=(r?:Row)=>r?[r.availableQty,r.reservedQty,r.inboundQty]:null
  const items=Array.from(new Set([...before.keys(),...now.keys()])).sort().map(sku=>{
    const a=before.get(sku),b=now.get(sku)
    const status=!a?'仅平台':!b?'仅 ERP':!a.asin||a.asin!==b.asin||a.fnsku&&b.fnsku&&a.fnsku!==b.fnsku?'标识待核对':
      a.availableQty!==b.availableQty||a.reservedQty!==b.reservedQty||a.inboundQty!==b.inboundQty?'数量变化':'一致'
    return {sku,status,localAsin:a?.asin??null,liveAsin:b?.asin??null,local:qty(a),live:qty(b),
      delta:a&&b&&status!=='标识待核对'?b.availableQty-a.availableQty:null}
  })
  return {items,localCount:local.length,liveCount:live.length,changed:items.filter(r=>r.delta!==null&&r.delta!==0).length}
}

// 每个维度只计一次，未返回的核对结果不推断为通过或缺失。
export function inventoryReviewFlags(row:ReturnType<typeof inventoryDiff>['items'][number],listing?:string,
  cost?:{cost:string;ledgerStatus:string},issues?:readonly string[]){
  const flags:string[]=[]
  if(row.live?.[0]===0)flags.push('FBA 可售为零')
  if(row.status!=='一致')flags.push('库存差异')
  if(listing&&listing!=='商品一致')flags.push('清单待核对')
  if(cost&&(cost.cost!=='有美元参考价'||cost.ledgerStatus!=='有台账成本'))flags.push('成本或台账待核对')
  if(issues?.length)flags.push('利润明细待核对')
  return flags
}

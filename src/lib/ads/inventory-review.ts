import {createHash} from 'node:crypto'
import type {UnifiedInventorySnapshot} from '../sync/types'
import {inventoryDiff} from './inventory-diff'

type Stock=Pick<UnifiedInventorySnapshot,'sku'|'asin'|'fnsku'|'availableQty'|'reservedQty'|'inboundQty'>
type Local=Stock&{id:string;updatedAt:Date;fcDetail:unknown}
type Scope={marketplaceId:string;configId:string;version:Date;sealed:boolean;sellerId?:string;configuredSite?:string;
  accounts:{id:string;shopId:string|null;updatedAt:Date}[]}
const hash=(input:unknown)=>createHash('sha256').update(JSON.stringify(input)).digest('hex')

// 仅形成供独立人工核验的范围，数量或商品编号相同不构成授权。
export function inventoryReview(scope:Scope,local:Local[],live:UnifiedInventorySnapshot[]){
  const {sellerId,marketplaceId,accounts}=scope
  const issues:string[]=[]
  if(!scope.sealed)issues.push('同步配置尚未加密')
  if(!sellerId?.trim()||sellerId!==sellerId.trim()||sellerId===marketplaceId)issues.push('同步配置缺少有效卖家编号')
  if(scope.configuredSite!==marketplaceId)issues.push('同步凭证中的站点未核对')
  const account=accounts.length===1?accounts[0]:null
  if(!account||!account.shopId||account.shopId===marketplaceId||account.shopId!==sellerId)
    issues.push('ERP 店铺未唯一匹配卖家')
  if(!live.length||live.some(r=>r.platformCode!=='amazon'||r.marketplaceId!==marketplaceId))
    throw Error('库存站点或来源异常')
  const diff=inventoryDiff(local,live)
  const expected=account&&sellerId?hash([marketplaceId,account.id,sellerId]):null
  const current=new Map(live.map(r=>[r.sku,r]))
  let legacy=0,conflicts=0,unmatched=0
  const details=local.map(r=>{
    const meta=r.fcDetail as {ownerKey?:string;platformAccountId?:string}|null
    const now=current.get(r.sku)
    if(meta?.ownerKey!=null||meta?.platformAccountId!=null){
      if(!expected||meta.ownerKey!==expected||meta.platformAccountId!==account?.id)conflicts++
    }else{
      legacy++
      if(!now||!r.asin?.trim()||!r.fnsku?.trim()||now.asin!==r.asin||now.fnsku!==r.fnsku)unmatched++
    }
    return JSON.stringify([r.id,r.updatedAt,r.sku,r.asin,r.fnsku,r.availableQty,r.reservedQty,r.inboundQty,
      meta?.ownerKey,meta?.platformAccountId])
  }).sort()
  if(conflicts)issues.push('已有库存归属存在冲突')
  if(unmatched)issues.push('历史 SKU 缺少完整的 ASIN 与 FNSKU 对照')
  const digest=legacy&&!issues.length?hash(['fba-review-v1',scope.configId,scope.version,expected,account?.updatedAt,details,
    live.map(r=>JSON.stringify([r.sku,r.asin,r.fnsku,r.availableQty,r.reservedQty,r.inboundQty,r.platformUpdatedAt])).sort()]):null
  return {...diff,review:{legacy,unmatched,conflicts,issues,digest}}
}

import type {UnifiedListingSnapshot} from '../sync/types'

type Product={sku:string;asin?:string|null}
// 在售清单只能证明所查站点返回了哪些商品。没有记录不代表商品已删除或可清理库存。
export function listingScope(site:string,listings:UnifiedListingSnapshot[],inventory:Product[]){
  const indexed=new Map<string,string|null>()
  for(const line of listings){
    if(line.platformCode!=='amazon'||line.marketplaceId!==site||!line.sku?.trim()||indexed.has(line.sku))
      throw Error('商品清单来源异常')
    indexed.set(line.sku,line.asin?.trim()||null)
  }
  const seen=new Set<string>()
  const items=inventory.map(r=>{
    if(!r.sku?.trim()||seen.has(r.sku))throw Error('库存 SKU 无效')
    seen.add(r.sku)
    const asin=indexed.get(r.sku)
    const state=asin===undefined?'清单未返回':!asin||!r.asin?.trim()?'标识缺失':asin===r.asin?'商品一致':'ASIN 冲突'
    return {sku:r.sku,state,listingAsin:asin??null}
  })
  const count=(status:string)=>items.filter(r=>r.state===status).length
  return {items,counts:{matched:count('商品一致'),absent:count('清单未返回'),missing:count('标识缺失'),
    conflicts:count('ASIN 冲突'),listingOnly:[...indexed.keys()].filter(k=>!seen.has(k)).length}}
}

type Sample={items:unknown;profitDetails:{sku:string|null;platformAccountId:string|null}[];platformAccountId:string}

// 仅检查商品维度。现时清单和 FBA 不能证明历史订单的归属或实际利润。
export function orderProductReview(listings:ReturnType<typeof listingScope>,inventory:Product[],orders:Sample[]){
  const products=new Map(inventory.map(r=>[r.sku,r.asin]))
  const status=new Map(listings.items.map(r=>[r.sku,r.state]))
  const result={orders:orders.length,missingItems:0,incomplete:0,noInventory:0,notListed:0,
    mismatch:0,listingConflicts:0,matched:0,profitRows:0,profitNeedsReview:0}
  for(const order of orders){
    const items=Array.isArray(order.items)?order.items:[]
    const accepted=new Set<string>()
    let valid=!!items.length
    if(!valid)result.missingItems++
    for(const item of items){
      const sku=item?.sku,asin=item?.platformProductId
      if(typeof sku!=='string'||!sku.trim()||typeof asin!=='string'||!/^[A-Z0-9]{10}$/.test(asin)||
        !Number.isSafeInteger(item.quantity)||item.quantity<=0)result.incomplete++
      else if(!products.has(sku))result.noInventory++
      else if(status.get(sku)==='ASIN 冲突')result.listingConflicts++
      else if(products.get(sku)!==asin)result.mismatch++
      else if(status.get(sku)!=='商品一致')result.notListed++
      else{result.matched++;accepted.add(sku);continue}
      valid=false
    }
    for(const p of order.profitDetails){
      result.profitRows++
      if(!valid||!p.sku||!accepted.has(p.sku)||p.platformAccountId!==order.platformAccountId)result.profitNeedsReview++
    }
  }
  return result
}

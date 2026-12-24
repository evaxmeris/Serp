import type {PrismaClient} from '@prisma/client'
import type {listingScope} from './listing-scope'

export type SkuPair={sku:string;asin:string;target:string}
export function parseSkuPairs(text:string){
  if(typeof text!=='string'||text.length>100000)throw Error('清单过大')
  const lines=text.replace(/^\uFEFF/,'').split(/\r?\n/).filter(line=>line.trim())
  if(lines[0]==='亚马逊 SKU\tFBA ASIN\tERP SKU')lines.shift()
  if(lines.length<1||lines.length>500)throw Error('请粘贴 1 至 500 行')
  const seen=new Set<string>()
  return lines.map((line,i)=>{
    const parts=line.split('\t')
    const [sku,asin,target]=parts
    if(parts.length!==3||parts.some(v=>!v||v!==v.trim()||v.length>128||/[\u0000-\u001f]/.test(v))||
       !/^[A-Z0-9]{10}$/.test(asin)||seen.has(sku))throw Error('第 '+(i+1)+' 行字段缺失、格式不符或 SKU 重复')
    seen.add(sku)
    return {sku,asin,target}
  })
}

// 仅核验映射候选，不将同名 SKU、商品主档成本或当前库存当作历史结算凭证。
export async function reviewSkuPairs(db:PrismaClient,pairs:SkuPair[],live:{sku:string;asin?:string|null;fnsku?:string|null}[],
  listing:ReturnType<typeof listingScope>|null){
  const products=await db.product.findMany({where:{sku:{in:pairs.flatMap(r=>[r.target,r.sku])},deletedAt:null,status:'ACTIVE'},
    select:{sku:true,id:true,currency:true,costPrice:true}})
  const ledger=await db.overseasInventory.findMany({where:{sku:{in:pairs.map(r=>r.sku)},warehouse:{isActive:true,type:'FBA',
    country:{in:['US','USA','美国','United States']}}},select:{sku:true,asin:true,fnsku:true,productId:true}})
  const listings=new Map(listing?.items.map(i=>[i.sku,i]))
  const inventory=new Map(live.map(i=>[i.sku,i]))
  const catalog=new Map(products.map(p=>[p.sku,p]))
  return pairs.map(({sku,asin,target})=>{
    const product=catalog.get(target),stock=inventory.get(sku),item=listings.get(sku)
    const issues:string[]=[]
    if(!stock||stock.asin!==asin)issues.push('FBA 商品缺失或已变化')
    if(item?.state!=='商品一致'||item.listingAsin!==asin)issues.push('卖家清单未验证')
    if(target!==sku&&catalog.has(sku))issues.push('已有同编号 ERP 商品')
    if(!product)issues.push('ERP 商品未找到或未启用')
    else{
      if(!product.costPrice.greaterThan(0))issues.push('缺少有效参考成本')
      if(product.currency!=='USD')issues.push('成本需换汇')
      if(ledger.some(l=>l.sku===sku&&(l.productId!==product.id||l.asin!==asin||!l.fnsku||l.fnsku!==stock?.fnsku)))
        issues.push('海外仓台账冲突')
    }
    if(pairs.some(p=>p.target===target&&p.asin!==asin))issues.push('不同 ASIN 指向同一 ERP 商品')
    return {sku,asin,target,issues}
  })
}

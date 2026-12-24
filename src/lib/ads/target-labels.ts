const labels=new Map([
  ['ASIN_SAME_AS','指定商品'],
  ['ASIN_EXPANDED_FROM','扩展商品'],
  ['ASIN_CATEGORY_SAME_AS','商品类目'],
  ['KEYWORD_GROUP_SAME_AS','关键词组'],
  ['QUERY_HIGH_REL_MATCHES','紧密匹配'],
  ['QUERY_BROAD_REL_MATCHES','宽泛匹配'],
  ['ASIN_ACCESSORY_RELATED','关联商品'],
  ['ASIN_SUBSTITUTE_RELATED','同类替代商品'],
  ['ASIN_BRAND_SAME_AS','指定品牌']
])

// 每个定向只按第一项归类一次，保留复合条件原文。
export function targetLabel(expression:string){
  return labels.get(expression.split(' ',1)[0])??'其他条件'
}
export function targetSummary(rows:{expression:string;state:string}[]){
  const counts=new Map<string,{total:number;enabled:number;paused:number}>()
  for(const row of rows){
    const label=targetLabel(row.expression)
    const entry=counts.get(label)??{total:0,enabled:0,paused:0}
    entry.total++
    if(row.state==='启用')entry.enabled++
    if(row.state==='暂停')entry.paused++
    counts.set(label,entry)
  }
  return [...counts].sort((a,b)=>b[1].total-a[1].total)
}

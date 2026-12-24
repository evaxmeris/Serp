import {isUsMarket} from './bid-market'
import {reviewBids, type Daily} from './bid-review'

type Term = Daily & {term:string}
// One keyword-day. Search term evidence never augments the targeting totals.
export function reviewSearchTerms(parent:Daily, terms:readonly Term[]) {
  reviewBids(parent,[parent],[])
  if(!isUsMarket(parent.marketplaceId)||parent.currency!=='USD') throw Error('Expected US scope')
  const seen=new Set<string>()
  const fields=['clicks','impressions','spendMicros','salesMicros'] as const
  const remaining={clicks:parent.clicks,impressions:parent.impressions,
    spendMicros:parent.spendMicros,salesMicros:parent.salesMicros}
  const missing=new Set<typeof fields[number]>()
  const evidence=terms.map(row=>{
    reviewBids(parent,[row],[])
    const key=row.term.trim().toLowerCase()
    if(!key || seen.has(key) || row.day!==parent.day || row.keywordText!==parent.keywordText)
      throw Error('Ambiguous term or keyword-day')
    seen.add(key)
    for(const field of fields){
      const left=remaining[field], value=row[field]
      if(left===null || value===null) missing.add(field)
      else if(value>left) throw Error('Breakdown exceeds targeting total')
      else remaining[field]=left-value
    }
    // An unfinished term also invalidates the residual sales figure.
    if(parent.mature!==true || row.mature!==true) missing.add('salesMicros')
    const signal=parent.mature!==true || row.mature!==true || fields.some(f=>row[f]===null || parent[f]===null)
      ?'WAIT':row.salesMicros!>0?'ATTRIBUTED_SALES':row.spendMicros!>0?'SPEND_WITHOUT_SALES':'NO_SPEND'
    if(signal==='WAIT') missing.add('salesMicros')
    return {term:row.term,source:row.source,signal,spendMicros:row.spendMicros,
      salesMicros:signal==='WAIT'?null:row.salesMicros}
  })
  if(parent.mature!==true) missing.add('salesMicros')
  for(const field of missing) remaining[field]=null
  return {day:parent.day,source:parent.source,evidence,remaining,executable:false as const}
}

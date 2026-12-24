import {reviewSearchTerms} from './bid-terms'
import {assessBidCandidate} from './bid-advice'
import {reviewTargetReport} from './bid-review-report'
import type {ScopedBudget,SpendTarget} from './bid-guardrails'

// Local rehearsal only. Values are synthetic and never derived from an account.
export function rehearseBid(cents:number, condition:'growth'|'mature'|'limited'|'pending'|'profit'){
  const day='2026-01-01'
  const startMs=Date.parse(day+'T00:00:00Z')
  const scope={adAccountId:'simulation',marketplaceId:'US',currency:'USD',timeZone:'UTC',
    startMs,endMs:startMs+86400000}
  const key={amazonCampaignId:'sample',adGroupId:'group',externalId:'keyword',matchType:'EXACT' as const}
  const target:SpendTarget={...scope,...key,productId:'example',attributionDays:7}
  const budgets:ScopedBudget[]=(['GLOBAL','PRODUCT','KEYWORD'] as const).map(level=>({...scope,level,
    ...(level==='GLOBAL'?{}:{productId:'example'}),...(level==='KEYWORD'?key:{}),
    limit:10000000,spent:condition==='limited'?9500000:5000000,reserved:0,hard:true}))
  const observation={...scope,productId:'example',orders:0,final:true,source:'sample'}
  const stability={days:2,minimumOrders:1,observations:[{...observation,day},{...observation,day:'2025-12-31'}]}
  const report=reviewTargetReport(target,{...target,id:'sample',reportType:'TARGETING',granularity:'DAILY',
    from:day,through:day,matureThrough:condition==='pending'?undefined:day,
    rawRows:[{...key,campaignId:'sample',date:day,targeting:'example',impressions:100,clicks:5,
      spend:1,attributedSales7d:5}]},[],{from:day,through:day,openingBidMicros:400000,source:'sample'})
  return assessBidCandidate(target,startMs+1000,{budgets,stability,phase:condition==='mature'?'mature':'growth',
    provenBroad:false,inventoryReady:true,currency:'USD',incrementalSpend:1000000,
    incrementalContributionBeforeAds:condition==='profit'?1250000:2000000,minimumIncrementalProfit:500000},
    report,Number.isSafeInteger(cents)?cents*10000:0,50000)
}

export function rehearseTerms(mature:boolean){
  const parent={adAccountId:'simulation',marketplaceId:'US',amazonCampaignId:'sample',
    adGroupId:'group',externalId:'keyword',matchType:'EXACT' as const,currency:'USD',
    timeZone:'UTC',attributionDays:7,day:'2026-01-01',keywordText:'example',mature,
    impressions:100,clicks:5,spendMicros:1000000,salesMicros:5000000,source:'sample'}
  const term={...parent,source:'sample-terms',impressions:40,clicks:2}
  return reviewSearchTerms(parent,[
    {...term,term:'example',spendMicros:500000},
    {...term,term:'examples',spendMicros:300000,salesMicros:0}
  ])
}

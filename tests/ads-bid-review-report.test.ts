import type { Scope } from '../src/lib/ads/bid-review'
import {reviewTargetReport, type ReportInput} from '../src/lib/ads/bid-review-report'
const scope:Scope={adAccountId:'demo',marketplaceId:'US',amazonCampaignId:'1',adGroupId:'2',
  externalId:'3',matchType:'EXACT',timeZone:'America/Los_Angeles',currency:'USD',attributionDays:7}
const row={date:'2026-12-01',campaignId:1,adGroupId:'2',externalId:'3',targeting:'Face Massager',
  matchType:'Exact',impressions:100,clicks:'3',spend:'1.001001',attributedSales7d:'4',bid:99,cpc:3}
const report:ReportInput={...scope,id:'synthetic',reportType:'TARGETING',granularity:'DAILY',
  from:row.date,through:row.date,rawRows:[row]}
test('preserves input provenance, never infers bid from snapshot or CPC',()=>{
  const result=reviewTargetReport(scope,report,[])
  expect(result.completeMetrics).toBe(true)
  expect(result.review?.periods[0]).toMatchObject({kind:'unknown',bidMicros:null})
  expect(result.review?.periods[0].rows[0].source).toBe('synthetic#rawRows[0]')
  expect(result.review?.total).toMatchObject({spendMicros:1001001,provisional:true})
})
test('blank money and both boundary gaps are explicit',()=>{
  const result=reviewTargetReport(scope,{...report,from:'2026-11-30',through:'2026-12-02',
    rawRows:[{...row,spend:''}]},[])
  expect(result.missingDays).toEqual(['2026-11-30','2026-12-02'])
  expect(result.review?.total.spendMicros).toBeNull()
  expect(result.completeMetrics).toBe(false)
})
test('duplicates, malformed amounts, dates, or rounded identifiers cannot count',()=>{
  for (const rawRows of [[row,row],[{...row,spend:'1 USD'}],[{...row,date:'2026-02-30'}],
    [{...row,externalId:1e18}],[{...row,matchType:'BROAD'}]]) {
    const result=reviewTargetReport(scope,{...report,rawRows},[])
    expect(result.issues.length).toBeGreaterThan(0)
    expect(result.review).toBeNull()
  }
})
test('other campaigns excluded and search term reports refused',()=>{
  expect(reviewTargetReport(scope,{...report,rawRows:[row,{...row,campaignId:7}]},[]).completeMetrics).toBe(true)
  for(const diff of [{reportType:'SEARCH_TERM'},{granularity:'SUMMARY'},{currency:'EUR'},{attributionDays:14}])
    expect(()=>reviewTargetReport(scope,{...report,...diff},[])).toThrow()
})

import {normalizeBidLog} from '../src/lib/ads/bid-review-report'
const event={...scope,eventId:'e1',effectiveAt:'2026-12-02T01:00:00Z',newBid:'0.31',evidence:'fixture'}
test('the same event exported twice yields one local mixed day and one new bid',()=>{
  const log=normalizeBidLog(scope,[event,{...event,effectiveAt:'2026-12-01T17:00:00-08:00'}])
  expect(log).toHaveLength(1)
  const through='2026-12-02'
  const input={...report,through,rawRows:[row,{...row,date:through}]}
  const history={from:row.date,through,openingBidMicros:200000,source:'baseline'}
  const result=reviewTargetReport(scope,input,log,history)
  expect(result.review?.periods.map(p=>[p.kind,p.bidMicros])).toEqual([['mixed',null],['stable',310000]])
  expect(result.review?.total.spendMicros).toBe(2002002)
})
test('rejects ambiguous, out-of-scope or unevidenced logs',()=>{
  for (const diff of [{newBid:'0.5'},{eventId:'other'},{currency:'EUR'},{evidence:''},
    {effectiveAt:'2026-12-01T17:00:00'},{effectiveAt:'2026-02-30T17:00:00Z'},{newBid:0}])
    expect(()=>normalizeBidLog(scope,[event,{...event,...diff}])).toThrow()
})
test('missing bid remains null despite other available metrics',()=>{
  const missing={...event,newBid:null,cpc:1,bid:0.8}
  expect(normalizeBidLog(scope,[missing])[0].bidMicros).toBeNull()
})

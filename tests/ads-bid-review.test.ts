import {reviewBids, Scope, Daily, Change} from '../src/lib/ads/bid-review'
const s:Scope = {adAccountId:'fixture', marketplaceId:'US', amazonCampaignId:'a',
  adGroupId:'g', externalId:'k', matchType:'EXACT', currency:'USD',
  timeZone:'America/Los_Angeles', attributionDays:7}
const date = (n:number) => '2026-12-0'+n
const daily:Daily[] = [1,2,3,4,5,6].map(n=>({...s,day:date(n),keywordText:'Face Massager',
  impressions:100*n,clicks:2,spendMicros:n*1e6,salesMicros:10e6,mature:n<6,source:'fixture-'+n}))
const changes:Change[] = [4,6].map(n=>({...s,effectiveAt:date(n)+'T02:00:00Z',
  bidMicros:n*1e5,source:'synthetic log'}))
const history={from:date(1),through:date(6),openingBidMicros:300000,source:'synthetic baseline'}

test('local dates, three stable periods, two mixed days and conserved totals',()=>{
  const r=reviewBids(s,daily,changes,history)
  expect(r.periods.map(p=>p.kind)).toEqual(['stable','mixed','stable','mixed','stable'])
  expect(r.periods.map(p=>p.bidMicros)).toEqual([300000,null,400000,null,600000])
  expect(r.periods.map(p=>p.metrics.spendMicros)).toEqual([3e6,3e6,4e6,5e6,6e6])
  expect(r.total.spendMicros).toBe(21e6)
  expect(r.periods[0].metrics).toMatchObject({ctr:4/300,cpc:0.75,acos:0.15,provisional:false})
  expect(r.total.provisional).toBe(true)
})
test('missing history and a missing day do not imply zero or a stable bid',()=>{
  const r=reviewBids(s,[daily[0],daily[3]],[])
  expect(r.gaps).toHaveLength(1)
  expect(r.periods.map(p=>p.kind)).toEqual(['unknown','unknown'])
})
test('null amounts, zero denominators and missing baseline',()=>{
  const r=reviewBids(s,[{...daily[0],impressions:0,clicks:0,salesMicros:0,spendMicros:null}],[],
    {...history,openingBidMicros:null})
  expect(r.total).toMatchObject({ctr:null,cpc:null,acos:null,spendMicros:null})
  expect(r.periods[0].kind).toBe('unknown')
})
test('intraday changes retain all evidence but count spend once',()=>{
  const r=reviewBids(s,daily,[...changes,{...changes[0],effectiveAt:date(4)+'T03:00:00Z',bidMicros:500000}],history)
  expect(r.periods[1].changes).toHaveLength(2)
  expect(r.periods[2].bidMicros).toBe(500000)
  expect(r.total.spendMicros).toBe(21e6)
})
test('never merge campaigns, currencies or match types by text',()=>{
  for (const diff of [{amazonCampaignId:'b'},{currency:'EUR'},{matchType:'BROAD' as const}])
    expect(()=>reviewBids(s,daily,[{...changes[0],...diff}],history)).toThrow()
  expect(()=>reviewBids(s,[...daily,daily[0]],[])).toThrow()
})
test('keep broad target separate from query',()=>{
  const broad:Scope={...s,matchType:'BROAD'}
  const row={...daily[0],...broad,keywordText:'Face Sculpting',searchTerms:['Face Sculpting Tool']}
  expect(reviewBids(broad,[row],[]).periods[0].rows[0]).toEqual(row)
})
test('partial coverage and null sales keep spend but cannot produce ACoS',()=>{
  const r=reviewBids(s,[daily[0],{...daily[1],salesMicros:null},daily[2]],[],
    {...history,from:date(2),through:date(2)})
  expect(r.periods.map(p=>p.kind)).toEqual(['unknown','stable','unknown'])
  expect(r.missingMetrics).toEqual([date(2)])
  expect(r.total).toMatchObject({spendMicros:6e6,acos:null})
})
test('reject ambiguous times and inconsistent report timezones',()=>{
  for (const diff of [{effectiveAt:'2026-12-04T12:00:00'},{timeZone:'UTC'}])
    expect(()=>reviewBids(s,daily,[{...changes[0],...diff}],history)).toThrow()
  expect(()=>reviewBids(s,daily,[changes[0],changes[0]],history)).toThrow()
})

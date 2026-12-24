import {reviewSearchTerms} from '../src/lib/ads/bid-terms'
const parent={adAccountId:'demo',marketplaceId:'US',amazonCampaignId:'c',adGroupId:'g',externalId:'k',
  matchType:'BROAD' as const,currency:'USD',timeZone:'UTC',attributionDays:7,day:'2026-01-01',
  keywordText:'sample',impressions:12,clicks:3,spendMicros:30,salesMicros:50,mature:true,source:'daily'}
const term={...parent,term:'sample a',source:'terms',impressions:5,clicks:1,spendMicros:10,salesMicros:0}
test('reconciles partial evidence without adding costs or issuing commands',()=>{
  const result=reviewSearchTerms(parent,[term,{...term,term:'sample b',salesMicros:50}])
  expect(result.remaining).toEqual({impressions:2,clicks:1,spendMicros:10,salesMicros:0})
  expect(result.evidence.map(r=>r.signal)).toEqual(['SPEND_WITHOUT_SALES','ATTRIBUTED_SALES'])
  expect(result.executable).toBe(false)
})
test('missing or provisional data never counts as zero sales',()=>{
  for(const change of [{mature:false},{salesMicros:null}])
    expect(reviewSearchTerms(parent,[{...term,...change}]).evidence[0].signal).toBe('WAIT')
})
test('rejects duplicated, excessive and mismatched breakdowns',()=>{
  for(const change of [{term:' SAMPLE A '},{day:'2026-01-02'},{adAccountId:'other'},{spendMicros:21}])
    expect(()=>reviewSearchTerms(parent,[term,{...term,term:'b',...change}])).toThrow()
})
test('a missing amount cannot mask a known excess',()=>{
  expect(()=>reviewSearchTerms(parent,[{...term,spendMicros:null},{...term,term:'b',spendMicros:31}])).toThrow()
})

test('US marketplace business key is accepted without mixing codes in a breakdown',()=>{
  const marketplaceId='ATVPDKIKX0DER'
  const us={...parent,marketplaceId}
  expect(reviewSearchTerms(us,[{...term,marketplaceId}]).evidence).toHaveLength(1)
  expect(()=>reviewSearchTerms(us,[term])).toThrow()
  expect(()=>reviewSearchTerms({...parent,marketplaceId:'CA'},[])).toThrow()
})

test('mixed attribution hides provisional and residual sales but reconciles spend',()=>{
  const mixed=reviewSearchTerms(parent,[term,{...term,term:'other',mature:false,salesMicros:20}])
  expect(mixed.evidence.map(row=>row.salesMicros)).toEqual([0,null])
  expect(mixed.remaining.salesMicros).toBeNull()
  expect(mixed.remaining.spendMicros).toBe(10)
  expect(reviewSearchTerms({...parent,mature:false},[]).remaining.salesMicros).toBeNull()
})

test('incomplete term evidence cannot expose hidden sales through the remainder',()=>{
  const result=reviewSearchTerms(parent,[{...term,clicks:null,salesMicros:20}])
  expect(result.evidence[0].salesMicros).toBeNull()
  expect(result.remaining.salesMicros).toBeNull()
  expect(result.remaining.spendMicros).toBe(20)
})

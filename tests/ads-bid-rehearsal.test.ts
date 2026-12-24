import {rehearseBid,rehearseTerms} from '../src/lib/ads/bid-rehearsal'
test('preview remains offline and respects the underlying bid rules',()=>{
  expect(rehearseBid(43,'growth')).toMatchObject({candidateMicros:430000,executable:false})
  for(const scenario of ['limited','mature','pending'] as const)
    expect(rehearseBid(43,scenario)).toMatchObject({candidateMicros:null,executable:false})
  for(const cents of [40,46,0,NaN,40.5]) expect(rehearseBid(cents,'growth').candidateMicros).toBeNull()
})

test('profit floor blocks otherwise eligible bids without changing growth results',()=>{
  for(const cents of [41,43,45]){
    const blocked=rehearseBid(cents,'profit')
    expect(blocked.reasons).toContain('PROFIT_FLOOR')
    expect(blocked.candidateMicros).toBeNull()
    expect(rehearseBid(cents,'growth').candidateMicros).toBe(cents*10000)
  }
})

test('search term preview reconciles only the reported spend and waits for attribution',()=>{
  const review=rehearseTerms(true)
  expect(review.remaining.spendMicros).toBe(200000)
  expect(review.evidence.map(row=>row.signal)).toEqual(['ATTRIBUTED_SALES','SPEND_WITHOUT_SALES'])
  expect(rehearseTerms(false).evidence.every(row=>row.signal==='WAIT')).toBe(true)
})

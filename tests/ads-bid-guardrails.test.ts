import {simulateSpend, type BidScenario} from '../src/lib/ads/bid-guardrails'

const base:BidScenario={phase:'growth',currency:'USD',inventoryReady:true,provenBroad:false,
  incrementalSpend:20,incrementalContributionBeforeAds:30,minimumIncrementalProfit:10,
  budgets:(['GLOBAL','PRODUCT','KEYWORD'] as const).map(level=>({level,limit:100,spent:70,reserved:10,hard:true}))}
const run=(patch:Partial<BidScenario>)=>simulateSpend({...base,...patch})
test('exact budget and profit boundary is still not executable',()=>{
  expect(run({})).toEqual({status:'SIMULATION_ONLY',reasons:[],executable:false})
})
test('protect mature and proven campaigns, inventory takes precedence',()=>{
  expect(run({phase:'mature'}).status).toBe('HOLD')
  expect(run({provenBroad:true}).status).toBe('HOLD')
  expect(run({inventoryReady:false,phase:'mature'}).status).toBe('BLOCKED')
})
test('reserved budget counts at each scope, soft limits escalate',()=>{
  for (const b of base.budgets) {
    for(const hard of [true,false]) {
      const budgets=base.budgets.map(x=>x===b?{...x,reserved:11,hard}:x)
      const result=run({budgets})
      expect(result.status).toBe(hard?'BLOCKED':'REVIEW')
      expect(result.reasons).toContain('LIMIT_'+b.level)
    }
  }
})
test('new product cap is required and enforced',()=>{
  expect(run({phase:'new'}).reasons).toContain('UNVERIFIED_NEW_PRODUCT')
  expect(run({phase:'new',budgets:[...base.budgets,{...base.budgets[0],level:'NEW_PRODUCT',limit:99}]}).status).toBe('BLOCKED')
})
test('profit conflicts, unknown costs and duplicate scopes require review',()=>{
  expect(run({minimumIncrementalProfit:11}).reasons).toContain('PROFIT_FLOOR')
  expect(run({incrementalSpend:null}).status).toBe('REVIEW')
  expect(run({budgets:[...base.budgets,base.budgets[0]]}).status).toBe('REVIEW')
})

import {simulateScopedSpend, type SpendTarget, type ScopedBudget} from '../src/lib/ads/bid-guardrails'
const windowScope={adAccountId:'demo',marketplaceId:'US',currency:'USD',timeZone:'America/Los_Angeles',startMs:100,endMs:200}
const key={amazonCampaignId:'a',adGroupId:'b',externalId:'c',matchType:'EXACT' as const}
const target:SpendTarget={...windowScope,...key,productId:'p',attributionDays:7}
const caps:ScopedBudget[]=base.budgets.map(b=>({...b,...windowScope,
  ...(b.level==='GLOBAL'?{}:{productId:'p'}),...(b.level==='KEYWORD'?key:{})}))
test('simulation requires all allocations from one window and target',()=>{
  expect(simulateScopedSpend(target,100,{...base,budgets:caps}).status).toBe('SIMULATION_ONLY')
  for (const now of [99,200,NaN]) expect(simulateScopedSpend(target,now,{...base,budgets:caps}).status).toBe('REVIEW')
  for (const diff of [{adAccountId:'other'},{marketplaceId:'other'},{productId:'other'},
    {currency:'EUR'},{timeZone:'UTC'},{endMs:201},{externalId:'other'},{amazonCampaignId:'old'},
    {adGroupId:'other'},{matchType:'BROAD' as const}]) {
    const budgets=caps.map(b=>b.level==='KEYWORD'?{...b,...diff}:b)
    expect(simulateScopedSpend(target,100,{...base,budgets}).reasons).toContain('SCOPE_UNVERIFIED')
  }
})
test('a product limit cannot masquerade as a global limit and validated limits still block',()=>{
  const bad=caps.map(b=>({...b,productId:'p'}))
  expect(simulateScopedSpend(target,100,{...base,budgets:bad}).status).toBe('REVIEW')
  expect(simulateScopedSpend(target,100,{...base,budgets:caps,incrementalSpend:21}).status).toBe('BLOCKED')
})

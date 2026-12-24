import {assessBidCandidate} from '../src/lib/ads/bid-advice'
import {reviewTargetReport} from '../src/lib/ads/bid-review-report'
import type {ScopedBudget,SpendTarget} from '../src/lib/ads/bid-guardrails'
const windowScope={adAccountId:'demo',marketplaceId:'US',currency:'USD',timeZone:'UTC',startMs:100,endMs:200}
const key={amazonCampaignId:'a',adGroupId:'b',externalId:'c',matchType:'EXACT' as const}
const target:SpendTarget={...windowScope,...key,productId:'p',attributionDays:7}
const budgets:ScopedBudget[]=(['GLOBAL','PRODUCT','KEYWORD'] as const).map(level=>({...windowScope,level,
  ...(level==='GLOBAL'?{}:{productId:'p'}),...(level==='KEYWORD'?key:{}),limit:100,spent:50,reserved:20,hard:true}))
const observation={...windowScope,productId:'p',day:'2026-01-01',orders:0,final:true,source:'fixture'}
const stability={days:2,minimumOrders:1,observations:[observation,{...observation,day:'2025-12-31',orders:1}]}
const scenario={budgets,stability,phase:'growth' as const,provenBroad:false,inventoryReady:true,currency:'USD' as const,
  incrementalSpend:20,incrementalContributionBeforeAds:50,minimumIncrementalProfit:20}
const day='2026-01-01'
const report={...target,id:'fixture',reportType:'TARGETING',granularity:'DAILY',from:day,through:day,matureThrough:day,
  rawRows:[{...key,campaignId:'a',date:day,targeting:'example',impressions:30,clicks:2,spend:1,attributedSales7d:5}]}
const coverage={from:day,through:day,openingBidMicros:200000,source:'synthetic'}
const data=reviewTargetReport(target,report,[],coverage)
test('bounded simulation never issues a command',()=>{
  const result=assessBidCandidate(target,150,scenario,data,210000,10000)
  expect(result).toEqual({status:'SIMULATION_ONLY',candidateMicros:210000,reasons:[],executable:false})
  expect(assessBidCandidate(target,150,scenario,data,210001,10000).candidateMicros).toBeNull()
})
test('maturity, proven terms, inventory, budget and profit veto proposed bid',()=>{
  for(const diff of [{phase:'mature' as const},{provenBroad:true},{inventoryReady:false},
    {incrementalSpend:31},{minimumIncrementalProfit:31},{incrementalSpend:0}])
    expect(assessBidCandidate(target,150,{...scenario,...diff},data,210000,10000).candidateMicros).toBeNull()
})
test('wrong scope, provisional, incomplete, mixed or unknown days cannot suggest a price',()=>{
  for(const input of [reviewTargetReport(target,report,[]),
    reviewTargetReport(target,{...report,matureThrough:undefined},[],coverage),
    reviewTargetReport(target,report,[{...target,effectiveAt:day+'T12:00:00Z',bidMicros:123000,source:'sample'}],coverage),
    {...data,completeMetrics:false},{...data,review:{...data.review!,scope:{...target,externalId:'other'}}}])
    expect(assessBidCandidate(target,150,scenario,input,210000,10000).candidateMicros).toBeNull()
})
test('stable daily orders protect both directions even under a growth label',()=>{
  const observations=stability.observations.map(row=>({...row,orders:1}))
  for(const price of [190000,210000]){
    const result=assessBidCandidate(target,150,{...scenario,stability:{...stability,observations}},data,price,10000)
    expect(result).toMatchObject({status:'HOLD',candidateMicros:null,executable:false})
  }
})
test('unknown product history requires review',()=>{
  for(const diff of [{day:'2025-12-31'},{day:'2025-12-30'},{final:false},{productId:'other'},{orders:-1}]){
    const observations=[{...observation,...diff},stability.observations[1]]
    expect(assessBidCandidate(target,150,{...scenario,stability:{...stability,observations}},data,210000,10000)
      .reasons).toContain('STABILITY_UNVERIFIED')
  }
})

import {previewSimulation,simulationReview} from '../src/lib/ads/bid-audit'
test('simulation audit pins evidence, separates actors and expires at window end',()=>{
  const draft:Parameters<typeof previewSimulation>[0]={id:'demo',author:'one',
    inputs:[target,150,scenario,data,210000,10000]}
  const {digest}=previewSimulation(draft)
  const audit=simulationReview(draft,'two',digest,'WOULD_ACCEPT',160)
  expect(audit).toMatchObject({executable:false,mode:'SIMULATION_ONLY'})
  expect(simulationReview(draft,'two',digest,'WOULD_REJECT',170)?.key).toEqual(audit?.key)
  expect(simulationReview(draft,'one',digest,'WOULD_ACCEPT',160)).toBeNull()
  expect(simulationReview(draft,'two',digest,'WOULD_ACCEPT',200)).toBeNull()
  draft.inputs[2]={...scenario,phase:'mature'}
  expect(simulationReview(draft,'two',digest,'WOULD_ACCEPT',160)).toBeNull()
  const current=previewSimulation(draft).digest
  expect(simulationReview(draft,'two',current,'WOULD_ACCEPT',160)).toBeNull()
  expect(simulationReview(draft,'two',current,'WOULD_REJECT',160)?.executable).toBe(false)
})

import {recordSimulation} from '../src/lib/ads/bid-audit'
test('only one simulated review survives retries and contradictory decisions',async()=>{
  const draft:Parameters<typeof previewSimulation>[0]={id:'fixture',author:'a',
    inputs:[target,150,scenario,data,210000,10000]}
  const {digest}=previewSimulation(draft)
  type Store=Parameters<typeof recordSimulation>[0]
  const records=new Map<string,Parameters<Store['createMany']>[0]['data']>()
  const store:Store={
    async createMany({data}){
      if(records.has(data.id)) return {count:0}
      records.set(data.id,data)
      return {count:1}
    },
    async findUnique({where}){return records.get(where.id)??null}
  }
  const review=(actor:string,at:number)=>recordSimulation(store,draft,actor,digest,'WOULD_ACCEPT',at)
  expect(await review('a',151)).toBe('INVALID')
  expect(await Promise.all([review('b',160),review('b',161),review('c',162)]))
    .toEqual(['RECORDED','DUPLICATE','CONFLICT'])
  expect(await recordSimulation(store,draft,'b',digest,'WOULD_REJECT',165)).toBe('CONFLICT')
  expect(records.size).toBe(1)
  expect([...records.values()][0].details).toEqual({digest,at:160,executable:false})
})

import {bindSimulationReview} from '../src/lib/ads/bid-audit'
test('server binds reviewer, permission, account and time before audit',async()=>{
  const draft:Parameters<typeof previewSimulation>[0]={id:'fixture',author:'a',
    inputs:[target,150,scenario,data,210000,10000]}
  const {digest}=previewSimulation(draft)
  const createMany=jest.fn(async()=>({count:1}))
  const deps:Parameters<typeof bindSimulationReview>[0]={
    currentUser:async()=>({id:'b'}),hasPermission:async(user,code)=>user==='b'&&code==='ads:admin',
    accountAllowed:async(user,account)=>user==='b'&&account===target.adAccountId,
    loadDraft:async()=>draft,clock:()=>160,store:{createMany,findUnique:async()=>null}}
  let calls=0
  for(const change of [{currentUser:async()=>null},{hasPermission:async()=>false},
    {accountAllowed:async()=>false},{loadDraft:async()=>null},
    {hasPermission:async()=>++calls===1}]){
    expect(await bindSimulationReview({...deps,...change})('fixture',digest,'WOULD_ACCEPT')).toBe('DENIED')
  }
  expect(createMany).not.toHaveBeenCalled()
  expect(await bindSimulationReview(deps)('fixture',digest,'WOULD_ACCEPT')).toBe('RECORDED')
  expect(createMany).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({userId:'b'})}))
})

import {bindSimulationView} from '../src/lib/ads/bid-audit'
test('simulation view checks actor and account and omits evidence payloads',async()=>{
  const draft:Parameters<typeof previewSimulation>[0]={id:'fixture',author:'a',
    inputs:[target,150,scenario,data,210000,10000]}
  const deps:Parameters<typeof bindSimulationView>[0]={
    currentUser:async()=>({id:'reader'}),hasPermission:async(_,code)=>code==='ads:view',
    accountAllowed:async(_,account)=>account===target.adAccountId,
    loadDraft:async()=>draft,clock:()=>160}
  expect(await bindSimulationView(deps)('fixture')).toEqual({
    ...previewSimulation(draft),id:'fixture',mode:'SIMULATION_ONLY',expiresAt:200,baselineMicros:200000})
  let reads=0
  for(const changes of [{clock:()=>200},{accountAllowed:async()=>false},
    {currentUser:async()=>({id:String(++reads)})},{hasPermission:async()=>false}])
    expect(await bindSimulationView({...deps,...changes})('fixture')).toBeNull()
  draft.inputs[0]={...target,externalId:'different'}
  expect(await bindSimulationView(deps)('fixture')).toBeNull()
})
test('later bid logs invalidate the historical baseline even across an offset boundary',async()=>{
  const newer=reviewTargetReport(target,report,[{...target,effectiveAt:day+'T20:00:00-05:00',
    bidMicros:300000,source:'later'}],coverage)
  const draft:Parameters<typeof previewSimulation>[0]={id:'stale',author:'a',
    inputs:[target,150,scenario,newer,210000,10000]}
  const preview=previewSimulation(draft)
  expect(preview.reasons).toContain('BID_CHANGED_AFTER_REPORT')
  expect(preview.candidateMicros).toBeNull()
  expect(simulationReview(draft,'b',preview.digest,'WOULD_ACCEPT',160)).toBeNull()
  const view=bindSimulationView({currentUser:async()=>({id:'b'}),hasPermission:async()=>true,
    accountAllowed:async()=>true,loadDraft:async()=>draft,clock:()=>160})
  expect((await view('stale'))?.baselineMicros).toBeNull()
})

test('draft replacement or account revocation during review prevents audit writes',async()=>{
  const draft:Parameters<typeof previewSimulation>[0]={id:'changing',author:'a',
    inputs:[target,150,scenario,data,210000,10000]}
  const {digest}=previewSimulation(draft)
  for(const change of ['replace','revoke']){
    let loads=0,checks=0
    const createMany=jest.fn(async()=>({count:1}))
    const review=bindSimulationReview({currentUser:async()=>({id:'b'}),hasPermission:async()=>true,
      accountAllowed:async()=>++checks===1||change!=='revoke',
      loadDraft:async()=>++loads===1||change!=='replace'?draft:{...draft,author:'other'},
      clock:()=>160,store:{createMany,findUnique:async()=>null}})
    expect(await review(draft.id,digest,'WOULD_ACCEPT')).toBe('DENIED')
    expect(createMany).not.toHaveBeenCalled()
  }
})

test('out-of-scope evidence and invalid draft timestamps cannot generate rejection records',()=>{
  const draft:Parameters<typeof previewSimulation>[0]={id:'scope',author:'a',
    inputs:[target,150,scenario,data,210000,10000]}
  const reject=()=>simulationReview(draft,'b',previewSimulation(draft).digest,'WOULD_REJECT',160)
  for(const time of [NaN,99,150.5]){
    draft.inputs[1]=time
    expect(reject()).toBeNull()
  }
  draft.inputs[1]=150
  draft.inputs[0]={...target,adAccountId:'different'}
  expect(reject()).toBeNull()
})

import {transactionalSimulationReview} from '../src/lib/ads/bid-audit'
test('serialization conflict discards simulated review without an implicit retry',async()=>{
  const tx={id:'transaction'}
  let attempts=0
  const review=transactionalSimulationReview<typeof tx>({
    async $transaction(work,options){
      attempts++
      expect(options.isolationLevel).toBe('Serializable')
      await work(tx)
      throw {code:'P2034'}
    }
  },context=>{
    expect(context).toBe(tx)
    return {currentUser:async()=>null,hasPermission:async()=>false,accountAllowed:async()=>false,
      loadDraft:async()=>null,clock:()=>160,store:{createMany:async()=>({count:0}),findUnique:async()=>null}}
  })
  expect(await review('id','digest','WOULD_REJECT')).toBe('CONFLICT')
  expect(attempts).toBe(1)
})

import {bindTransactionalAudit} from '../src/lib/ads/bid-audit'
test('account, permission, draft and audit use one transaction, final permission loss stops write',async()=>{
  const draft:Parameters<typeof previewSimulation>[0]={id:'tx',author:'a',
    inputs:[target,150,scenario,data,210000,10000]}
  const {digest}=previewSimulation(draft)
  const createMany=jest.fn(async()=>({count:1}))
  const tx={auditLog:{createMany,findUnique:async()=>null}}
  let reads=0,allowed=false
  const review=bindTransactionalAudit<typeof tx>({$transaction:work=>work(tx)},{
    currentUser:async()=>({id:'b'}),clock:()=>160,
    permission:async current=>{expect(current).toBe(tx);return allowed||reads<2},
    account:async current=>{expect(current).toBe(tx);return true},
    draft:async current=>{expect(current).toBe(tx);reads++;return draft}
  })
  expect(await review('tx',digest,'WOULD_ACCEPT')).toBe('DENIED')
  expect(createMany).not.toHaveBeenCalled()
  allowed=true
  expect(await review('tx',digest,'WOULD_ACCEPT')).toBe('RECORDED')
  expect(createMany).toHaveBeenCalledTimes(1)
})

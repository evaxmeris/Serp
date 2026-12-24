// Simulation only. Amounts in USD millionths, all projections use the same window.
// This is a review signal, never a platform command or an authorization.
type Level = 'GLOBAL' | 'PRODUCT' | 'KEYWORD' | 'NEW_PRODUCT'
type Amount = number | null
interface Budget {
  level: Level
  limit: Amount
  spent: Amount
  reserved: Amount
  hard: boolean
}
export interface BidScenario {
  phase: 'new' | 'growth' | 'mature'
  provenBroad: boolean
  inventoryReady: boolean
  currency: 'USD'
  incrementalSpend: Amount
  incrementalContributionBeforeAds: Amount
  minimumIncrementalProfit: Amount
  budgets: readonly Budget[]
}

const amount = (n: Amount): n is number => n !== null && Number.isSafeInteger(n) && n >= 0

export function simulateSpend(s:BidScenario) {
  const reasons:string[] = []
  const required:Level[] = ['GLOBAL','PRODUCT','KEYWORD']
  if (s.phase === 'new') required.push('NEW_PRODUCT')
  const locked = s.phase === 'mature' || s.provenBroad === true
  let blocked = false
  if (locked) reasons.push('PROTECTED')
  if (s.inventoryReady !== true) {
    blocked = true
    reasons.push('INVENTORY')
  }
  if (s.currency !== 'USD' || !['new','growth','mature'].includes(s.phase) ||
      typeof s.provenBroad !== 'boolean') reasons.push('SCOPE_UNVERIFIED')
  const cost = s.incrementalSpend
  const contribution = s.incrementalContributionBeforeAds
  const minimum = s.minimumIncrementalProfit
  if (!amount(cost) || !amount(contribution) || !amount(minimum)) reasons.push('MISSING_ECONOMICS')
  else if (contribution - cost < minimum) reasons.push('PROFIT_FLOOR')
  for (const level of required) {
    const entries = s.budgets.filter(b=>b.level === level)
    if (entries.length !== 1) {
      reasons.push('UNVERIFIED_'+level)
      continue
    }
    const {limit,spent,reserved,hard}=entries[0]
    if (!amount(limit) || !amount(spent) || !amount(reserved) || typeof hard !== 'boolean') {
      reasons.push('UNVERIFIED_'+level)
    } else if (amount(cost) && limit - spent - reserved < cost) {
      reasons.push('LIMIT_'+level)
      if (hard) blocked = true
    }
  }
  const status = blocked ? 'BLOCKED' : locked ? 'HOLD' : reasons.length ? 'REVIEW' : 'SIMULATION_ONLY'
  return {status,reasons,executable:false as const}
}

import type { Scope } from './bid-review'

export type SpendWindow = Pick<Scope,'adAccountId'|'marketplaceId'|'currency'|'timeZone'> & {
  startMs:number
  endMs:number
}
export type SpendTarget = Scope & SpendWindow & {productId:string}
export type ScopedBudget = Budget & SpendWindow & {
  productId?:string
  amazonCampaignId?:string
  adGroupId?:string
  externalId?:string
  matchType?:Scope['matchType']
}

// Callers must send the selected allocations, never a pool from other accounts.
// Only the global cap spans products; all limits share a half-open time window.
export function simulateScopedSpend(target:SpendTarget, nowMs:number,
  scenario:Omit<BidScenario,'budgets'> & {budgets:readonly ScopedBudget[]}) {
  const invalid = () => ({status:'REVIEW' as const,reasons:['SCOPE_UNVERIFIED'],executable:false as const})
  const shared = ['adAccountId','marketplaceId','currency','timeZone','startMs','endMs'] as const
  const keyword = ['amazonCampaignId','adGroupId','externalId','matchType'] as const
  if (![target.startMs,target.endMs,nowMs].every(Number.isSafeInteger) ||
      nowMs < target.startMs || nowMs >= target.endMs || scenario.currency !== target.currency ||
      target.currency !== 'USD' || !['EXACT','PHRASE','BROAD'].includes(target.matchType) ||
      [target.adAccountId,target.marketplaceId,target.productId,target.timeZone,...keyword.map(k=>target[k])]
        .some(x=>typeof x !== 'string' || !x.trim())) return invalid()
  for (const budget of scenario.budgets) {
    if (shared.some(k=>budget[k]!==target[k]) ||
        !['GLOBAL','PRODUCT','NEW_PRODUCT','KEYWORD'].includes(budget.level) ||
        (budget.level==='NEW_PRODUCT' && scenario.phase!=='new') ||
        budget.productId !== (budget.level==='GLOBAL'?undefined:target.productId) ||
        keyword.some(k=>budget[k] !== (budget.level==='KEYWORD'?target[k]:undefined))) return invalid()
  }
  return simulateSpend(scenario)
}

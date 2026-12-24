import {simulateScopedSpend, type SpendTarget} from './bid-guardrails'
import type {reviewTargetReport} from './bid-review-report'

type Input = ReturnType<typeof reviewTargetReport>
type Scenario = Parameters<typeof simulateScopedSpend>[2] & {
  stability?: {days:number, minimumOrders:number, observations:readonly {
    productId:string, adAccountId:string, marketplaceId:string, timeZone:string,
    day:string, orders:number, final:boolean, source:string
  }[]}
}

// Product-level protection. Thresholds come from the operator, never CPC or sales.
function stabilitySignal(target:SpendTarget, through:string|undefined, policy:Scenario['stability']) {
  if (!policy || !through || !Number.isSafeInteger(policy.days) || policy.days<1 ||
      !Number.isSafeInteger(policy.minimumOrders) || policy.minimumOrders<1 ||
      !Array.isArray(policy.observations) || policy.observations.length!==policy.days)
    return 'UNKNOWN'
  const dates=new Set<number>()
  let stable=true
  for (const row of policy.observations) {
    const time=Date.parse(row.day)
    const offset=(Date.parse(through)-time)/86400000
    if (!Number.isInteger(offset) || offset<0 || offset>=policy.days || dates.has(time) ||
        new Date(time).toISOString().slice(0,10)!==row.day || row.final!==true ||
        !row.source?.trim() || !Number.isSafeInteger(row.orders) || row.orders<0 ||
        row.productId!==target.productId || row.adAccountId!==target.adAccountId ||
        row.marketplaceId!==target.marketplaceId || row.timeZone!==target.timeZone)
      return 'UNKNOWN'
    dates.add(time)
    if (row.orders<policy.minimumOrders) stable=false
  }
  return stable?'STABLE':'BELOW_THRESHOLD'
}

// Evaluate an operator-supplied candidate. No platform command or implied authorization.
export function assessBidCandidate(target:SpendTarget, nowMs:number, scenario:Scenario,
  report:Input, proposedMicros:number, maxStepMicros:number) {
  const gate=simulateScopedSpend(target,nowMs,scenario)
  const reasons=[...gate.reasons]
  const review=report.review
  const scopeKeys=['adAccountId','marketplaceId','currency','timeZone','attributionDays',
    'amazonCampaignId','adGroupId','externalId','matchType'] as const
  if (!review || scopeKeys.some(k=>review.scope[k]!==target[k])) reasons.push('REPORT_SCOPE')
  if (!report.completeMetrics || report.issues.length || report.missingDays.length ||
      review?.gaps.length || review?.missingMetrics.length) reasons.push('INCOMPLETE_REPORT')
  const last=review?.periods[review.periods.length-1]
  const through=last?.rows[last.rows.length-1]?.day
  if (through && review?.events.some(event=>event.day>through)) reasons.push('BID_CHANGED_AFTER_REPORT')
  const stability=stabilitySignal(target,through,scenario.stability)
  if (stability==='UNKNOWN') reasons.push('STABILITY_UNVERIFIED')
  if (stability==='STABLE') reasons.push('STABLE_ORDERS')
  const bid=last?.bidMicros
  if (!last || last.kind!=='stable' || bid==null || bid<=0) reasons.push('NO_STABLE_BASELINE')
  if (last?.metrics.provisional) reasons.push('PENDING_ATTRIBUTION')
  if (!Number.isSafeInteger(proposedMicros) || proposedMicros<=0 ||
      !Number.isSafeInteger(maxStepMicros) || maxStepMicros<=0 ||
      (bid!=null && Math.abs(proposedMicros-bid)>maxStepMicros)) reasons.push('INVALID_STEP')
  if (proposedMicros===bid) reasons.push('UNCHANGED')
  if (proposedMicros>(bid??0) && !scenario.incrementalSpend) reasons.push('MISSING_INCREMENT')
  const status=gate.status==='BLOCKED'||gate.status==='HOLD'?gate.status:
    stability==='STABLE'?'HOLD':reasons.length?'REVIEW':'SIMULATION_ONLY'
  return {status,reasons,executable:false as const,
    candidateMicros:status==='SIMULATION_ONLY'?proposedMicros:null}
}

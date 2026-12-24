import { reviewBids, type Scope, type Daily, type Change, type History } from './bid-review'

/** Input is a verified daily TARGETING export, never the search-term breakdown.
 * The adapter does not assume that an upload by itself proves timezone or maturity.
 */
export interface ReportInput {
  id: string
  updatedAt?: string
  adAccountId: string
  marketplaceId: string
  currency: string
  timeZone: string
  reportType: string
  granularity: string
  attributionDays: number
  from: string
  through: string
  matureThrough?: string
  rawRows: readonly Record<string, unknown>[]
}

function iso(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10) !== value)
    throw new Error('Expected an unambiguous reporting day')
  return value
}

function numberField(value: unknown, money = false): number | null {
  if (value == null || (typeof value === 'string' && !value.trim())) return null
  if (typeof value !== 'string' && typeof value !== 'number') throw new Error('Invalid metric')
  const text = String(value).trim()
  if (!(money ? /^\d+(\.\d{1,6})?$/ : /^\d+$/).test(text)) throw new Error('Invalid metric')
  const [whole, fraction = ''] = text.split('.')
  const result = Number(whole + (money ? fraction.padEnd(6, '0') : ''))
  if (!Number.isSafeInteger(result)) throw new Error('Metric out of range')
  return result
}

function id(value: unknown): string {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  if (typeof value === 'string' && value.trim()) return value.trim()
  throw new Error('Missing or imprecise targeting ID')
}

export function reviewTargetReport(scope:Scope, report:ReportInput,
                                   changes:readonly Change[], history?:History) {
  if (!report.id.trim() || report.reportType !== 'TARGETING' || report.granularity !== 'DAILY' ||
      report.attributionDays !== 7 || report.attributionDays !== scope.attributionDays ||
      report.adAccountId !== scope.adAccountId || report.marketplaceId !== scope.marketplaceId ||
      report.timeZone !== scope.timeZone || report.currency !== scope.currency)
    throw new Error('Expected matching daily seven-day targeting report')
  const start = Date.parse(iso(report.from)), end = Date.parse(iso(report.through))
  if (end < start) throw new Error('Reversed report range')
  const cutoff = report.matureThrough ? iso(report.matureThrough) : null
  const rows:Daily[] = []
  const issues:{rowIndex:number, reason:string}[] = []
  const seen = new Set<string>()
  const duplicateDays = new Set<string>()
  report.rawRows.forEach((r, rowIndex) => {
    try {
      const match = id(r.matchType).toUpperCase()
      if (id(r.campaignId) !== scope.amazonCampaignId || id(r.adGroupId) !== scope.adGroupId ||
          id(r.externalId) !== scope.externalId) return
      if (match !== scope.matchType) throw new Error('Conflicting match type')
      const day = iso(r.date)
      if (day < report.from || day > report.through) throw new Error('Outside report window')
      if (seen.has(day)) {
        duplicateDays.add(day)
        throw new Error('Duplicate target day')
      }
      seen.add(day)
      if (typeof r.targeting !== 'string' || !r.targeting.trim()) throw new Error('Missing keyword')
      rows.push({...scope,day,keywordText:r.targeting.trim(),source:report.id+'#rawRows['+rowIndex+']',
        impressions:numberField(r.impressions), clicks:numberField(r.clicks),
        spendMicros:numberField(r.spend,true), salesMicros:numberField(r.attributedSales7d,true),
        mature:cutoff !== null && day <= cutoff})
    } catch (error) {
      issues.push({rowIndex,reason:error instanceof Error ? error.message : 'Invalid report row'})
    }
  })
  const usable = rows.filter(row => !duplicateDays.has(row.day))
  const observed = new Set(usable.map(row=>row.day))
  const missingDays:string[] = []
  for (let time=start;time<=end;time+=86400000) {
    const day = new Date(time).toISOString().slice(0,10)
    if (!observed.has(day)) missingDays.push(day)
  }
  const review = usable.length ? reviewBids(scope,usable,changes,history) : null
  const completeMetrics = !!review && !review.missingMetrics.length && !missingDays.length && !issues.length
  return {reportId:report.id, reportUpdatedAt:report.updatedAt, review, issues, missingDays, completeMetrics}
}

// Contract for a single target's read-only change export. Require the effective
// instant, not the time a recommendation was generated or a report downloaded.
export interface BidLogRow extends Scope {
  eventId: string
  effectiveAt: string
  newBid: string | number | null
  evidence: string
}

export function normalizeBidLog(scope: Scope, log: readonly BidLogRow[]): Change[] {
  const events = new Map<string,Change>()
  const keys = ['adAccountId','marketplaceId','amazonCampaignId','adGroupId','externalId',
    'matchType','currency','timeZone','attributionDays'] as const
  for (const row of log) {
    if (keys.some(k => row[k] !== scope[k]) || !row.evidence?.trim())
      throw new Error('Unverified bid log scope or evidence')
    const eventId = id(row.eventId)
    const timestamp = row.effectiveAt
    if (typeof timestamp !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(timestamp) ||
        !Number.isFinite(Date.parse(timestamp))) throw new Error('Expected offset-aware bid change time')
    iso(timestamp.slice(0,10))
    const effectiveAt = new Date(timestamp).toISOString()
    const bidMicros = numberField(row.newBid,true)
    if (bidMicros === 0) throw new Error('Zero bid requires reconciliation')
    const prior = events.get(eventId)
    if (prior) {
      if (prior.effectiveAt !== effectiveAt || prior.bidMicros !== bidMicros)
        throw new Error('Conflicting changes for one event')
      continue
    }
    events.set(eventId,{...scope,effectiveAt,bidMicros,source:row.evidence+'#'+eventId})
  }
  const result = [...events.values()].sort((a,b)=>a.effectiveAt.localeCompare(b.effectiveAt))
  if (result.some((row,i)=>i>0 && result[i-1].effectiveAt === row.effectiveAt))
    throw new Error('Ambiguous bid changes at same instant')
  return result
}

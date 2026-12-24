// One normalized keyword/day per report scope. Currency amounts use millionths.
// Search-term breakdowns are evidence only: never add them to targeting totals.
export interface Target {
  adAccountId: string
  marketplaceId: string
  amazonCampaignId: string
  adGroupId: string
  externalId: string
  matchType: 'EXACT' | 'PHRASE' | 'BROAD'
}
export interface Scope extends Target {
  currency: string
  timeZone: string // reconciled reporting timezone
  attributionDays: number
}
export interface Daily extends Scope {
  day: string
  keywordText: string
  searchTerms?: readonly string[]
  impressions: number | null
  clicks: number | null
  spendMicros: number | null
  salesMicros: number | null
  mature: boolean
  source: string
}
export interface Change extends Scope {
  effectiveAt: string // ISO timestamp with explicit offset
  bidMicros: number | null
  source: string
}
export interface History {
  // Only this inclusive interval has verified log coverage. Omit if unknown.
  from: string
  through: string
  openingBidMicros: number | null
  source: string
}
const fields = ['impressions', 'clicks', 'spendMicros', 'salesMicros'] as const
const keys = ['adAccountId', 'marketplaceId', 'amazonCampaignId', 'adGroupId',
  'externalId', 'matchType', 'currency', 'timeZone', 'attributionDays'] as const

function dateNumber(day: string) {
  const value = Date.parse(day + 'T00:00:00Z')
  if (!Number.isFinite(value) || new Date(value).toISOString().slice(0,10) !== day)
    throw new Error('Invalid report date')
  return value
}
function validAmount(value: number | null) {
  if (value !== null && (!Number.isSafeInteger(value) || value < 0))
    throw new Error('Expected a non-negative integer or null')
}
function metrics(rows: Daily[]) {
  function sum(field: typeof fields[number]) {
    let value = 0
    for (const row of rows) {
      const n = row[field]
      if (n === null) return null
      value += n
      validAmount(value)
    }
    return value
  }
  const impressions = sum('impressions'), clicks = sum('clicks')
  const spendMicros = sum('spendMicros'), salesMicros = sum('salesMicros')
  return { impressions, clicks, spendMicros, salesMicros,
    ctr: impressions && clicks !== null ? clicks / impressions : null,
    cpc: clicks && spendMicros !== null ? spendMicros / clicks / 1e6 : null,
    acos: salesMicros && spendMicros !== null ? spendMicros / salesMicros : null,
    provisional: rows.some(row => row.mature !== true) }
}

export function reviewBids(scope: Scope, daily: readonly Daily[], changes: readonly Change[],
                           history?: History) {
  if (!daily.length || keys.some(k => !String(scope[k] ?? '').trim()) ||
      !Number.isSafeInteger(scope.attributionDays) || scope.attributionDays < 1)
    throw new Error('Missing report scope or daily data')
  for (const row of [...daily, ...changes]) {
    if (keys.some(k => row[k] !== scope[k]) || !row.source?.trim())
      throw new Error('Mismatched scope or missing source')
  }
  if (history) {
    validAmount(history.openingBidMicros)
    if (!history.source?.trim() || dateNumber(history.from) > dateNumber(history.through))
      throw new Error('Invalid coverage')
  }
  const format = new Intl.DateTimeFormat('sv-SE', { timeZone: scope.timeZone,
    year:'numeric', month:'2-digit', day:'2-digit' })
  const events = changes.map(change => {
    validAmount(change.bidMicros)
    const time = Date.parse(change.effectiveAt)
    if (!Number.isFinite(time) || !/T.*(Z|[+-]\d\d:\d\d)$/.test(change.effectiveAt))
      throw new Error('Missing change offset or invalid timestamp')
    dateNumber(change.effectiveAt.slice(0,10))
    return { change, time, day: format.format(time) }
  }).sort((a,b) => a.time - b.time)
  const byDay = new Map<string, Change[]>()
  events.forEach(({day, change, time}, i) => {
    if (i && events[i-1].time === time) throw new Error('Ambiguous change sequence')
    const list = byDay.get(day) ?? []
    list.push(change)
    byDay.set(day, list)
  })
  const rows = [...daily].sort((a,b) => a.day.localeCompare(b.day))
  const periods: {kind:'stable'|'mixed'|'unknown', bidMicros:number|null, rows:Daily[]}[] = []
  const gaps: {after:string, before:string}[] = []
  let index = 0, bid = history?.openingBidMicros ?? null
  for (const [i,row] of rows.entries()) {
    const time = dateNumber(row.day)
    fields.forEach(field => validAmount(row[field]))
    const previous = rows[i-1]
    if (previous?.day === row.day) throw new Error('Duplicate daily row')
    const gap = previous && time - dateNumber(previous.day) > 86400000
    if (gap) gaps.push({after:previous.day, before:row.day})
    while (index < events.length && events[index].day < row.day) {
      const event = events[index++]
      if (history && event.day >= history.from) bid = event.change.bidMicros
    }
    const covered = history && history.from <= row.day && row.day <= history.through
    const kind = byDay.has(row.day) ? 'mixed' : covered && bid !== null ? 'stable' : 'unknown'
    const last = periods[periods.length-1]
    if (kind === 'stable' && !gap && last?.kind === kind && last.bidMicros === bid)
      last.rows.push(row)
    else periods.push({kind, bidMicros:kind === 'stable' ? bid : null, rows:[row]})
  }
  // Totals describe supplied observations only. Missing report dates cannot be imputed.
  const missingMetrics = rows.filter(row => fields.some(k => row[k] === null)).map(row => row.day)
  return { scope, history, gaps, missingMetrics, total:metrics(rows),
    periods: periods.map(p => ({...p, metrics:metrics(p.rows),
      changes:byDay.get(p.rows[0].day) ?? []})), events }
}

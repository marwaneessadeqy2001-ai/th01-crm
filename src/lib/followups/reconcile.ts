/**
 * T-005: reconcile the free service tier with Meta's pricing_analytics (migration 078's
 * `quota_apply_reconciliation`). Meta's own figure includes senders this app cannot see (a number
 * shared with another provider), so without it follow-ups on such a number stay "quota uncertain".
 *
 * Fail closed. `quota_apply_reconciliation` refreshes `reconciled_at` and treats a missing
 * FREE_CUSTOMER_SERVICE/SERVICE row as zero usage, so it is called ONLY with a response that passed
 * every check below. Anything missing, partial, duplicated, misaligned, stale or malformed writes
 * nothing; the old `reconciled_at` then ages out (quota_max_reconcile_age_hours) and follow-ups stay
 * blocked as quota_uncertain. No paid fallback exists. Read-only Graph calls only.
 *
 * Meta semantics used (official docs, see scripts/followups-dev/README.md "T-005"):
 *  - pricing_analytics is requested on the WABA; types FREE_CUSTOMER_SERVICE / FREE_ENTRY_POINT /
 *    REGULAR; categories include SERVICE. The analytics API has NO subtype, so the free tier cannot be
 *    separated from other free customer-service messages (policy-exempt): the figure is an UPPER BOUND
 *    of free-tier usage, which can only make us more conservative.
 *  - The free tier is 1,000 delivered service messages per phone number per month, reset at 12am
 *    Messaging-account timezone, effective 2026-10-01. Earlier months had unlimited free service
 *    messages, so their volume says nothing about the tier and is never reconciled.
 *  - FREE_ENTRY_POINT usage is excluded from the quota.
 *
 * Immediate fail closed (QA-011): 078 trusts `reconciled_at` for quota_max_reconcile_age_hours, so a
 * failed or ambiguous attempt must not leave earlier evidence usable. Every failure therefore clears
 * `reconciled_at` of that phone's current month (`deps.invalidate`, a service-role UPDATE of one
 * column; the higher `meta_reported_free` is kept), which makes 078 block as quota_uncertain at once.
 * If that clear cannot be done, the outcome is `blocking` and the cron skips the follow-up pass.
 * No migration is needed for this.
 */

/** First month in which FREE_CUSTOMER_SERVICE/SERVICE volume is bounded by the 1,000 tier. */
export const FIRST_TIER_PERIOD = '2026-10-01'
export const MAX_PAGES = 10
/**
 * Coverage is exact: every data point must start at the local month start and end exactly at the end
 * of the period we requested (now, never later). No reporting-lag allowance is assumed, because the
 * docs state none. A point that ends earlier is incomplete data, one that ends later is a future
 * period; both fail closed. If live Meta answers with different bucket ends, reconciliation fails
 * closed with a reason and the owner decides from the observed payload; nothing is guessed.
 */
const KNOWN_TYPES = new Set(['FREE_CUSTOMER_SERVICE', 'FREE_ENTRY_POINT', 'REGULAR'])

/** An account that is eligible for reconciliation but cannot be reconciled (no usable connection). */
export interface UnresolvedAccount { accountId: string; reason: string }

/** Every eligible account appears exactly once: as a target or as unresolved. Never silently omitted. */
export interface TargetListing { targets: ReconcileTarget[]; unresolved: UnresolvedAccount[] }

export interface ReconcileTarget {
  accountId: string
  phoneNumberId: string
  wabaId: string
  /** followup_settings.timezone, the same zone `followup__period` uses to pick the month. */
  timezone: string
}

export interface MonthWindow { period: string; startEpoch: number; nextStartEpoch: number }

export interface AnalyticsRequest { start: number; end: number; displayNumber: string }

export interface ReconcileDeps {
  now(): Date
  /** MUST throw when coverage cannot be established (a failed or incomplete read): never a partial list. */
  listTargets(): Promise<TargetListing>
  /** Clears reconciled_at of ALL of this account's quota rows (idempotent); throws on a database error. */
  invalidateAccount(accountId: string): Promise<void>
  /** Time budget for one pass in ms; targets not reached when it is spent are reported, never hidden. */
  budgetMs?: number
  /** The phone's display number, digits only; null when it cannot be read. */
  displayNumber(t: ReconcileTarget): Promise<string | null>
  /** null = no row yet. MUST throw on a database error: an error is never "no usage". */
  readQuota(t: ReconcileTarget, period: string): Promise<QuotaState | null>
  /** One Graph page: the first from `req`, later ones from Meta's `paging.next` URL. */
  fetchPage(t: ReconcileTarget, req: AnalyticsRequest | { next: string }): Promise<unknown>
  /** Calls quota_apply_reconciliation. */
  apply(t: ReconcileTarget, period: string, rows: ReconcileRow[], fetchedAt: Date): Promise<void>
  /** Clears reconciled_at for this phone and month (idempotent); throws on a database error. */
  invalidate(t: ReconcileTarget, period: string): Promise<void>
  /** Skip a number reconciled more recently than this many ms ago. */
  minIntervalMs?: number
}

export interface QuotaState {
  confirmed_free: number
  meta_reported_free: number | null
  reconciled_at: string | null
}

export interface ReconcileRow { pricing_type: string; pricing_category: string; volume: number }

export type ReconcileOutcome =
  | { status: 'applied'; freeServiceVolume: number }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; reason: string; /** earlier evidence was cleared, so 078 blocks at once */ invalidated: boolean }

export interface ReconcileSummary {
  applied: number
  skipped: number
  failed: number
  /** True when earlier evidence may still authorize follow-ups: a failure that could not be invalidated, or a pass that could not run. */
  blocking: boolean
  /** Eligible accounts the pass did not get to (time budget); their evidence is only trusted by age (078). */
  notReached: number
  /** Accounts that are eligible but have no usable connection (counted in `failed`). */
  unresolved: number
  error?: string
  results: { accountId: string; phoneNumberId: string; outcome: ReconcileOutcome }[]
}

const fail = (reason: string, invalidated = false): ReconcileOutcome => ({ status: 'failed', reason, invalidated })

// ---- time zone: month boundaries in the account's zone ----

function wall(utcMs: number, tz: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(new Date(utcMs))
  const g = (t: string) => Number(parts.find((p) => p.type === t)?.value)
  return { y: g('year'), m: g('month'), d: g('day'), asUtc: Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) }
}

/** UTC epoch seconds of local midnight on the first day of (y, m) in `tz`. */
function monthStart(y: number, m: number, tz: string): number {
  const target = Date.UTC(y, m - 1, 1)
  let t = target
  for (let i = 0; i < 3; i++) t = target - (wall(t, tz).asUtc - t)
  return Math.round(t / 1000)
}

/** The month containing `now` in `tz`; throws on an unknown zone (never guess). */
export function monthWindow(now: Date, tz: string): MonthWindow {
  const w = wall(now.getTime(), tz)
  const ny = w.m === 12 ? w.y + 1 : w.y
  const nm = w.m === 12 ? 1 : w.m + 1
  return {
    period: `${w.y}-${String(w.m).padStart(2, '0')}-01`,
    startEpoch: monthStart(w.y, w.m, tz),
    nextStartEpoch: monthStart(ny, nm, tz),
  }
}

// ---- response validation ----

export function digits(s: unknown): string {
  return typeof s === 'string' ? s.replace(/\D/g, '') : ''
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Collects the data points of one page; null when the shape is not exactly what the docs describe. */
function pagePoints(body: unknown): unknown[] | null {
  if (!isRecord(body)) return null
  const pa = body.pricing_analytics
  if (!isRecord(pa) || !Array.isArray(pa.data)) return null
  const out: unknown[] = []
  for (const entry of pa.data) {
    if (!isRecord(entry) || !Array.isArray(entry.data_points)) return null
    out.push(...entry.data_points)
  }
  return out
}

function nextUrl(body: unknown): string | null | 'bad' {
  const paging = isRecord(body) && isRecord(body.pricing_analytics) ? body.pricing_analytics.paging : undefined
  if (paging === undefined) return null
  if (!isRecord(paging)) return 'bad'
  if (paging.next === undefined) return null
  if (typeof paging.next !== 'string') return 'bad'
  try {
    const u = new URL(paging.next)
    return u.protocol === 'https:' && u.hostname === 'graph.facebook.com' && !u.username ? paging.next : 'bad'
  } catch {
    return 'bad'
  }
}

export interface Verified { rows: ReconcileRow[]; freeServiceVolume: number }

/** Returns the verified rows, or a failure reason. Pure. */
export interface VerifyContext {
  win: MonthWindow
  displayNumber: string
  /** End of the period we asked for, epoch seconds. */
  requestEnd: number
  confirmedFree: number
  previousMetaFree: number | null
}

export function verifyAnalytics(points: unknown[], ctx: VerifyContext): Verified | string {
  const { win, displayNumber, confirmedFree } = ctx
  if (points.length === 0) return 'empty_analytics'
  const seen = new Set<string>()
  const rows: ReconcileRow[] = []
  for (const p of points) {
    if (!isRecord(p)) return 'malformed_point'
    const { start, end, pricing_type, pricing_category, volume } = p
    if (!Number.isInteger(start) || !Number.isInteger(end)) return 'malformed_point'
    if (typeof pricing_type !== 'string' || typeof pricing_category !== 'string' || !pricing_category) return 'malformed_point'
    if (!Number.isInteger(volume) || (volume as number) < 0) return 'malformed_volume'
    const type = pricing_type.toUpperCase()
    if (!KNOWN_TYPES.has(type)) return 'unknown_pricing_type'
    // The requested filter is one number; anything else (or no number) cannot be attributed.
    if (digits(p.phone_number) !== displayNumber) return 'phone_mismatch'
    // Meta resets at 12am Messaging-account time: a point that does not start exactly at the local
    // month start means the zone differs from the configured one, or the period is not a month.
    if (start !== win.startEpoch) return 'period_misaligned'
    if ((end as number) <= (start as number) || (end as number) > win.nextStartEpoch) return 'period_misaligned'
    // Exact coverage of what we asked for: [month start, requestEnd]. Later is a future period,
    // earlier is incomplete (a one-second point 30 minutes into the month is not the month).
    if ((end as number) > ctx.requestEnd) return 'future_period'
    if ((end as number) < ctx.requestEnd) return 'incomplete_coverage'
    const category = pricing_category.toUpperCase()
    const key = `${type}|${category}`
    if (seen.has(key)) return 'duplicate_row'
    seen.add(key)
    rows.push({ pricing_type: type, pricing_category: category, volume: volume as number })
  }
  const free = rows.find((r) => r.pricing_type === 'FREE_CUSTOMER_SERVICE' && r.pricing_category === 'SERVICE')
  // The SQL treats an absent row as zero usage; absence here is ambiguous, so it is not trusted.
  if (!free) return 'no_free_service_row'
  // Our own delivered free-tier count can never exceed Meta's total for the number; if it does, Meta's
  // figure is lagging or incomplete and must not refresh freshness.
  if (free.volume < confirmedFree) return 'stale_or_incomplete'
  // Usage within a month only grows. 078 keeps the higher figure, so accepting a lower one would
  // refresh freshness from data we already know is behind.
  if (ctx.previousMetaFree !== null && free.volume < ctx.previousMetaFree) return 'decreased_free_volume'
  return { rows: rows.filter((r) => r.pricing_type !== 'FREE_ENTRY_POINT'), freeServiceVolume: free.volume }
}

// ---- orchestration ----

export async function reconcileTarget(t: ReconcileTarget, deps: ReconcileDeps): Promise<ReconcileOutcome> {
  const now = deps.now()
  let win: MonthWindow
  try {
    win = monthWindow(now, t.timezone)
  } catch {
    return fail('unknown_timezone') // no period to clear: blocking
  }
  if (win.period < FIRST_TIER_PERIOD) return { status: 'skipped', reason: 'before_free_tier' }

  let outcome: ReconcileOutcome
  try {
    outcome = await attempt(t, deps, now, win)
  } catch {
    outcome = fail('error')
  }
  if (outcome.status !== 'failed') return outcome
  // Earlier evidence must not outlive a failed or ambiguous check.
  try {
    await deps.invalidate(t, win.period)
    return { ...outcome, invalidated: true }
  } catch {
    return { ...outcome, invalidated: false }
  }
}

async function attempt(t: ReconcileTarget, deps: ReconcileDeps, now: Date, win: MonthWindow): Promise<ReconcileOutcome> {
  let quota: QuotaState | null
  try {
    quota = await deps.readQuota(t, win.period)
  } catch {
    return fail('quota_read_failed')
  }
  const min = deps.minIntervalMs ?? 6 * 3600_000
  if (quota?.reconciled_at && now.getTime() - Date.parse(quota.reconciled_at) < min) return { status: 'skipped', reason: 'fresh' }

  const display = await deps.displayNumber(t)
  if (!display) return fail('display_number_unavailable')

  const fetchedAt = now
  const requestEnd = Math.min(Math.floor(now.getTime() / 1000), win.nextStartEpoch)
  const points: unknown[] = []
  const seenUrls = new Set<string>()
  let req: AnalyticsRequest | { next: string } = { start: win.startEpoch, end: requestEnd, displayNumber: display }
  for (let page = 0; ; page++) {
    if (page >= MAX_PAGES) return fail('too_many_pages')
    const body = await deps.fetchPage(t, req)
    const got = pagePoints(body)
    if (!got) return fail('malformed_response')
    points.push(...got)
    const next = nextUrl(body)
    if (next === 'bad') return fail('bad_paging')
    if (next === null) break
    if (seenUrls.has(next)) return fail('paging_loop')
    seenUrls.add(next)
    req = { next }
  }

  const verified = verifyAnalytics(points, {
    win, displayNumber: display, requestEnd,
    confirmedFree: quota?.confirmed_free ?? 0,
    previousMetaFree: quota?.meta_reported_free ?? null,
  })
  if (typeof verified === 'string') return fail(verified)
  await deps.apply(t, win.period, verified.rows, fetchedAt)
  return { status: 'applied', freeServiceVolume: verified.freeServiceVolume }
}

/**
 * Where the pass starts changes every minute, so a few slow or failing accounts at the front cannot
 * use up the budget on every run and starve the rest. Stateless and deterministic for a given clock;
 * a pure rotation, so no target is added, dropped or repeated.
 */
export function rotateTargets<T>(targets: T[], nowMs: number): T[] {
  if (targets.length < 2) return targets
  const offset = Math.floor(nowMs / 60_000) % targets.length
  return [...targets.slice(offset), ...targets.slice(0, offset)]
}

/** One pass over every target; one target's failure never affects another. Errors are never thrown. */
export async function runReconciliation(deps: ReconcileDeps): Promise<ReconcileSummary> {
  const summary: ReconcileSummary = { applied: 0, skipped: 0, failed: 0, blocking: false, notReached: 0, unresolved: 0, results: [] }
  let listing: TargetListing
  try {
    listing = await deps.listTargets()
  } catch {
    // Coverage of the eligible accounts is uncertain: nothing may be trusted this tick.
    return { ...summary, blocking: true, error: 'list_targets_failed' }
  }
  // An eligible account with no usable connection is a failure, not an omission: its earlier evidence
  // is cleared (078 then blocks it as quota_uncertain); if that cannot be done the pass is blocking.
  for (const u of listing.unresolved) {
    let invalidated = true
    try {
      await deps.invalidateAccount(u.accountId)
    } catch {
      invalidated = false
      summary.blocking = true
    }
    summary.failed++
    summary.unresolved++
    summary.results.push({ accountId: u.accountId, phoneNumberId: '', outcome: { status: 'failed', reason: u.reason, invalidated } })
  }
  const started = deps.now().getTime()
  for (const t of rotateTargets(listing.targets, started)) {
    if (deps.budgetMs !== undefined && deps.now().getTime() - started >= deps.budgetMs) {
      summary.skipped++
      summary.notReached++
      summary.results.push({ accountId: t.accountId, phoneNumberId: t.phoneNumberId, outcome: { status: 'skipped', reason: 'not_reached' } })
      continue
    }
    let outcome: ReconcileOutcome
    try {
      outcome = await reconcileTarget(t, deps)
    } catch {
      outcome = fail('error') // reason only: never log tokens, numbers or response bodies
    }
    summary[outcome.status]++
    if (outcome.status === 'failed' && !outcome.invalidated) summary.blocking = true
    summary.results.push({ accountId: t.accountId, phoneNumberId: t.phoneNumberId, outcome })
  }
  // An account the pass did not get to keeps whatever evidence it had, which 078 would still accept for
  // up to 36 h: coverage is incomplete, so nothing may be trusted this tick (follow-ups are skipped).
  if (summary.notReached > 0) summary.blocking = true
  return summary
}

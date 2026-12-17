import { describe, expect, it, vi } from 'vitest'
import {
  FIRST_TIER_PERIOD, monthWindow, rotateTargets, reconcileTarget, runReconciliation, verifyAnalytics,
  type QuotaState, type ReconcileDeps, type ReconcileSummary, type ReconcileTarget, type TargetListing,
} from './reconcile'
import { runCronPasses } from './cron-pass'

const TZ = 'America/Los_Angeles'
const NOW = new Date('2026-11-10T12:00:00Z')
const win = monthWindow(NOW, TZ)
const T: ReconcileTarget = { accountId: 'acc-1', phoneNumberId: 'p1', wabaId: 'w1', timezone: TZ }
const PHONE = '15550783881'
const REQUEST_END = Math.floor(NOW.getTime() / 1000)

const pt = (over: Record<string, unknown> = {}) => ({
  start: win.startEpoch, end: REQUEST_END, phone_number: PHONE,
  pricing_type: 'FREE_CUSTOMER_SERVICE', pricing_category: 'SERVICE', volume: 40, ...over,
})
const page = (points: unknown[], next?: string) => ({ pricing_analytics: { data: [{ data_points: points }], ...(next ? { paging: { next } } : {}) } })

function setup(pages: unknown[], opts: { quota?: Partial<QuotaState> | null; display?: string | null } = {}) {
  let i = 0
  const apply = vi.fn(async () => {})
  const invalidate = vi.fn(async () => {})
  const invalidateAccount = vi.fn(async () => {})
  const fetchPage = vi.fn(async () => pages[Math.min(i++, pages.length - 1)])
  const deps: ReconcileDeps = {
    now: () => NOW,
    listTargets: async () => list(T),
    invalidateAccount,
    displayNumber: async () => (opts.display === undefined ? PHONE : opts.display),
    readQuota: async () => (opts.quota === undefined ? { confirmed_free: 10, meta_reported_free: null, reconciled_at: null }
      : opts.quota === null ? null : { confirmed_free: 0, meta_reported_free: null, reconciled_at: null, ...opts.quota }),
    fetchPage, apply, invalidate,
  }
  return { deps, apply, fetchPage, invalidate, invalidateAccount }
}
const list = (...targets: ReconcileTarget[]): TargetListing => ({ targets, unresolved: [] })
const NEXT = 'https://graph.facebook.com/v21.0/w1?after=abc'

describe('monthWindow (Meta resets at 12am Messaging-account time)', () => {
  it('uses the account zone, not UTC', () => {
    expect(win.period).toBe('2026-11-01')
    expect(new Date(win.startEpoch * 1000).toISOString()).toBe('2026-11-01T07:00:00.000Z') // PDT, UTC-7
    expect(new Date(win.nextStartEpoch * 1000).toISOString()).toBe('2026-12-01T08:00:00.000Z') // PST, UTC-8
  })
  it('picks the local month near a boundary', () => {
    const w = monthWindow(new Date('2026-11-01T03:00:00Z'), 'Asia/Tokyo') // 12:00 on 1 Nov in Tokyo
    expect(w.period).toBe('2026-11-01')
    expect(monthWindow(new Date('2026-11-01T03:00:00Z'), TZ).period).toBe('2026-10-01') // still 31 Oct in LA
  })
  it('rolls over December', () => {
    expect(new Date(monthWindow(new Date('2026-12-15T00:00:00Z'), 'UTC').nextStartEpoch * 1000).toISOString()).toBe('2027-01-01T00:00:00.000Z')
  })
  it('rejects an unknown zone instead of guessing', () => {
    expect(() => monthWindow(NOW, 'Mars/Base')).toThrow()
  })
})

describe('verifyAnalytics', () => {
  const ok = (points: unknown[], confirmed = 10, previous: number | null = null, requestEnd = REQUEST_END) =>
    verifyAnalytics(points, { win, displayNumber: PHONE, requestEnd, confirmedFree: confirmed, previousMetaFree: previous })
  it('accepts a complete month and excludes free-entry-point usage', () => {
    const r = ok([pt(), pt({ pricing_type: 'FREE_ENTRY_POINT', volume: 500 }), pt({ pricing_type: 'REGULAR', volume: 3 })])
    expect(r).toEqual({ freeServiceVolume: 40, rows: [
      { pricing_type: 'FREE_CUSTOMER_SERVICE', pricing_category: 'SERVICE', volume: 40 },
      { pricing_type: 'REGULAR', pricing_category: 'SERVICE', volume: 3 },
    ] })
  })
  it('a zero-volume row is real data; a missing row is not', () => {
    expect(ok([pt({ volume: 0 })], 0)).toMatchObject({ freeServiceVolume: 0 })
    expect(ok([pt({ pricing_type: 'REGULAR' })])).toBe('no_free_service_row')
    expect(ok([pt({ pricing_type: 'FREE_ENTRY_POINT' })])).toBe('no_free_service_row')
  })
  it.each([
    ['empty', [], 'empty_analytics'],
    ['non-object point', [null], 'malformed_point'],
    ['string volume', [pt({ volume: '40' })], 'malformed_volume'],
    ['negative volume', [pt({ volume: -1 })], 'malformed_volume'],
    ['fractional volume', [pt({ volume: 1.5 })], 'malformed_volume'],
    ['missing volume', [pt({ volume: undefined })], 'malformed_volume'],
    ['missing category', [pt({ pricing_category: '' })], 'malformed_point'],
    ['unknown pricing type', [pt({ pricing_type: 'FREE_TIER' })], 'unknown_pricing_type'],
    ['duplicate row', [pt(), pt({ volume: 41 })], 'duplicate_row'],
    ['other phone', [pt(), pt({ phone_number: '15550000000', pricing_type: 'REGULAR' })], 'phone_mismatch'],
    ['no phone', [pt({ phone_number: undefined })], 'phone_mismatch'],
    ['wrong zone (UTC midnight)', [pt({ start: Date.UTC(2026, 10, 1) / 1000 })], 'period_misaligned'],
    ['a day, not the month', [pt({ start: win.startEpoch + 86400 })], 'period_misaligned'],
    ['ends after the month', [pt({ end: win.nextStartEpoch + 1 })], 'period_misaligned'],
    ['end before start', [pt({ end: win.startEpoch })], 'period_misaligned'],
  ])('rejects %s', (_n, points, reason) => {
    expect(ok(points as unknown[])).toBe(reason)
  })
  it('rejects Meta below our own delivered free count (stale or incomplete)', () => {
    expect(ok([pt({ volume: 9 })], 10)).toBe('stale_or_incomplete')
    expect(ok([pt({ volume: 10 })], 10)).toMatchObject({ freeServiceVolume: 10 })
  })
  // QA-011 finding 1: complete reporting-period coverage
  it('rejects a month point that covers only one second from the month start', () => {
    expect(ok([pt({ end: win.startEpoch + 1 })])).toBe('incomplete_coverage')
    expect(ok([pt({ end: win.startEpoch + 1 }), pt({ pricing_type: 'REGULAR', end: win.startEpoch + 1 })])).toBe('incomplete_coverage')
  })
  it('QA-012 #1: a one-second point 30 minutes into the month is rejected (no lag allowance exists)', () => {
    const early = new Date(win.startEpoch * 1000 + 30 * 60_000)
    const requestEnd = Math.floor(early.getTime() / 1000)
    const v = (end: number) => verifyAnalytics([pt({ end })], { win, displayNumber: PHONE, requestEnd, confirmedFree: 0, previousMetaFree: null })
    expect(v(win.startEpoch + 1)).toBe('incomplete_coverage')
    expect(v(requestEnd - 1)).toBe('incomplete_coverage')
    expect(v(requestEnd - 600)).toBe('incomplete_coverage')
    expect(v(requestEnd)).toMatchObject({ freeServiceVolume: 40 })
  })
  it('QA-012 #2: a future reporting end is rejected, including the end of the month', () => {
    expect(ok([pt({ end: REQUEST_END + 1 })])).toBe('future_period')
    expect(ok([pt({ end: win.nextStartEpoch })])).toBe('future_period')
    expect(ok([pt({ end: REQUEST_END })])).toMatchObject({ freeServiceVolume: 40 })
  })
  it('rows that disagree on the period are rejected', () => {
    expect(ok([pt({ end: REQUEST_END }), pt({ pricing_type: 'REGULAR', end: REQUEST_END - 5 })])).toBe('incomplete_coverage')
    expect(ok([pt({ end: REQUEST_END }), pt({ pricing_type: 'REGULAR', end: win.nextStartEpoch })])).toBe('future_period')
  })
  // QA-011 finding 2: unexplained decrease
  it('rejects 80 free messages when Meta already reported 900', () => {
    expect(ok([pt({ volume: 80 })], 10, 900)).toBe('decreased_free_volume')
    expect(ok([pt({ volume: 900 })], 10, 900)).toMatchObject({ freeServiceVolume: 900 })
    expect(ok([pt({ volume: 901 })], 10, 900)).toMatchObject({ freeServiceVolume: 901 })
    expect(ok([pt({ volume: 0 })], 0, 0)).toMatchObject({ freeServiceVolume: 0 })
  })

  it('accepts a phone written with formatting', () => {
    expect(ok([pt({ phone_number: '+1 555-078-3881' })], 0)).toMatchObject({ freeServiceVolume: 40 })
  })
})

describe('reconcileTarget', () => {
  it('applies a verified month once, with the period and fetch time', async () => {
    const { deps, apply } = setup([page([pt()])])
    expect(await reconcileTarget(T, deps)).toEqual({ status: 'applied', freeServiceVolume: 40 })
    expect(apply).toHaveBeenCalledTimes(1)
    expect(apply).toHaveBeenCalledWith(T, '2026-11-01', [{ pricing_type: 'FREE_CUSTOMER_SERVICE', pricing_category: 'SERVICE', volume: 40 }], NOW)
  })
  it('requests the account month, one phone, and no more than now', async () => {
    const { deps, fetchPage } = setup([page([pt()])])
    await reconcileTarget(T, deps)
    expect(fetchPage).toHaveBeenCalledWith(T, { start: win.startEpoch, end: Math.floor(NOW.getTime() / 1000), displayNumber: PHONE })
  })
  it.each([
    ['empty data', [{ pricing_analytics: { data: [] } }], 'empty_analytics'],
    ['null body', [null], 'malformed_response'],
    ['no pricing_analytics', [{}], 'malformed_response'],
    ['data not an array', [{ pricing_analytics: { data: {} } }], 'malformed_response'],
    ['entry without data_points', [{ pricing_analytics: { data: [{}] } }], 'malformed_response'],
    ['paging not an object', [{ pricing_analytics: { data: [{ data_points: [pt()] }], paging: 'x' } }], 'bad_paging'],
    ['next on another host', [page([pt()], 'https://evil.example/v21.0/w1')], 'bad_paging'],
    ['next over http', [page([pt()], 'http://graph.facebook.com/v21.0/w1')], 'bad_paging'],
    ['next with credentials', [page([pt()], 'https://u:p@graph.facebook.com/x')], 'bad_paging'],
    ['next not a url', [page([pt()], 'nope')], 'bad_paging'],
  ])('fails closed on %s and writes nothing', async (_n, pages, reason) => {
    const { deps, apply } = setup(pages)
    expect(await reconcileTarget(T, deps)).toMatchObject({ status: 'failed', reason, invalidated: true })
    expect(apply).not.toHaveBeenCalled()
  })
  it('follows pagination and merges pages', async () => {
    const { deps, apply, fetchPage } = setup([
      page([pt()], NEXT),
      page([pt({ pricing_type: 'REGULAR', volume: 5 })]),
    ])
    expect((await reconcileTarget(T, deps)).status).toBe('applied')
    expect(fetchPage).toHaveBeenLastCalledWith(T, { next: NEXT })
    expect((apply.mock.calls[0] as unknown[])[2]).toHaveLength(2)
  })
  it('a duplicate across pages is rejected, not summed', async () => {
    const { deps, apply } = setup([page([pt()], NEXT), page([pt()])])
    expect(await reconcileTarget(T, deps)).toMatchObject({ status: 'failed', reason: 'duplicate_row' })
    expect(apply).not.toHaveBeenCalled()
  })
  it('a paging loop and an endless cursor stop', async () => {
    const same = setup([page([pt()], NEXT), page([pt({ pricing_type: 'REGULAR' })], NEXT)])
    expect(await reconcileTarget(T, same.deps)).toMatchObject({ status: 'failed', reason: 'paging_loop' })
    let n = 0
    const endless = setup([])
    endless.deps.fetchPage = async () => page([pt({ pricing_category: `C${n}` })], `${NEXT}${n++}`)
    expect(await reconcileTarget(T, endless.deps)).toMatchObject({ status: 'failed', reason: 'too_many_pages' })
    expect(endless.apply).not.toHaveBeenCalled()
  })
  it('does not refresh freshness from data that disagrees with our own count', async () => {
    const { deps, apply } = setup([page([pt({ volume: 3 })])], { quota: { confirmed_free: 20, reconciled_at: null } })
    expect(await reconcileTarget(T, deps)).toMatchObject({ status: 'failed', reason: 'stale_or_incomplete' })
    expect(apply).not.toHaveBeenCalled()
  })
  it('skips months before the 1,000 tier existed and a recently reconciled month', async () => {
    const early = setup([page([pt()])]); early.deps.now = () => new Date('2026-09-15T00:00:00Z')
    expect(await reconcileTarget(T, early.deps)).toEqual({ status: 'skipped', reason: 'before_free_tier' })
    expect(FIRST_TIER_PERIOD).toBe('2026-10-01')
    const fresh = setup([page([pt()])], { quota: { confirmed_free: 0, reconciled_at: new Date(NOW.getTime() - 3600_000).toISOString() } })
    expect(await reconcileTarget(T, fresh.deps)).toEqual({ status: 'skipped', reason: 'fresh' })
    expect(early.fetchPage).not.toHaveBeenCalled()
    expect(fresh.fetchPage).not.toHaveBeenCalled()
  })
  it('refreshes an old reconciliation', async () => {
    const { deps } = setup([page([pt()])], { quota: { confirmed_free: 0, reconciled_at: new Date(NOW.getTime() - 7 * 3600_000).toISOString() } })
    expect((await reconcileTarget(T, deps)).status).toBe('applied')
  })
  it('fails closed without a display number or with a bad zone, calling Meta for neither', async () => {
    const a = setup([page([pt()])], { display: null })
    expect(await reconcileTarget(T, a.deps)).toMatchObject({ status: 'failed', reason: 'display_number_unavailable' })
    expect(a.fetchPage).not.toHaveBeenCalled()
    const b = setup([page([pt()])])
    expect(await reconcileTarget({ ...T, timezone: 'Nope/Zone' }, b.deps)).toMatchObject({ status: 'failed', reason: 'unknown_timezone' })
    expect(b.fetchPage).not.toHaveBeenCalled()
  })
})

describe('QA-011: failures can no longer authorize follow-ups', () => {
  const fresh = new Date(NOW.getTime() - 7 * 3600_000).toISOString() // old enough to re-check, still inside 078's 36 h

  it('a one-second point is rejected, nothing is applied, and earlier evidence is cleared', async () => {
    const { deps, apply, invalidate } = setup([page([pt({ end: win.startEpoch + 1 })])], { quota: { confirmed_free: 0, reconciled_at: fresh } })
    expect(await reconcileTarget(T, deps)).toEqual({ status: 'failed', reason: 'incomplete_coverage', invalidated: true })
    expect(apply).not.toHaveBeenCalled()
    expect(invalidate).toHaveBeenCalledWith(T, '2026-11-01')
  })
  it('80 after 900 is rejected, freshness is not refreshed, evidence is cleared', async () => {
    const { deps, apply, invalidate } = setup([page([pt({ volume: 80 })])], { quota: { confirmed_free: 5, meta_reported_free: 900, reconciled_at: fresh } })
    expect(await reconcileTarget(T, deps)).toEqual({ status: 'failed', reason: 'decreased_free_volume', invalidated: true })
    expect(apply).not.toHaveBeenCalled()
    expect(invalidate).toHaveBeenCalledTimes(1)
  })
  it('a quota read error is a failure, never zero usage: Meta is not even asked', async () => {
    const { deps, apply, fetchPage, invalidate } = setup([page([pt()])])
    deps.readQuota = async () => { throw new Error('quota read failed') }
    expect(await reconcileTarget(T, deps)).toEqual({ status: 'failed', reason: 'quota_read_failed', invalidated: true })
    expect(fetchPage).not.toHaveBeenCalled()
    expect(apply).not.toHaveBeenCalled()
    expect(invalidate).toHaveBeenCalledTimes(1)
  })
  it.each([
    ['a Graph error', (d: ReconcileDeps) => { d.fetchPage = async () => { throw new Error('Graph 500') } }],
    ['a failed apply', (d: ReconcileDeps) => { d.apply = async () => { throw new Error('apply failed') } }],
    ['an unreadable display number', (d: ReconcileDeps) => { d.displayNumber = async () => null }],
  ])('%s also clears earlier evidence', async (_n, tweak) => {
    const { deps, invalidate } = setup([page([pt()])], { quota: { confirmed_free: 0, reconciled_at: fresh } })
    tweak(deps)
    const o = await reconcileTarget(T, deps)
    expect(o).toMatchObject({ status: 'failed', invalidated: true })
    expect(invalidate).toHaveBeenCalledTimes(1)
  })
  it('success and a fresh skip never clear evidence', async () => {
    const ok = setup([page([pt()])])
    await reconcileTarget(T, ok.deps)
    expect(ok.invalidate).not.toHaveBeenCalled()
    const skip = setup([page([pt()])], { quota: { reconciled_at: new Date(NOW.getTime() - 3600_000).toISOString() } })
    await reconcileTarget(T, skip.deps)
    expect(skip.invalidate).not.toHaveBeenCalled()
  })
  it('a failure that cannot be cleared makes the pass blocking; clearing is idempotent otherwise', async () => {
    const bad = setup([page([pt({ volume: 0 })])], { quota: { confirmed_free: 5, reconciled_at: fresh } })
    bad.deps.invalidate = async () => { throw new Error('invalidate failed') }
    const s = await runReconciliation(bad.deps)
    expect(s.blocking).toBe(true)
    expect(s.results[0].outcome).toMatchObject({ status: 'failed', invalidated: false })
    const good = setup([page([pt({ volume: 0 })])], { quota: { confirmed_free: 5, reconciled_at: fresh } })
    expect((await runReconciliation(good.deps)).blocking).toBe(false)
    expect((await runReconciliation(good.deps)).blocking).toBe(false)
  })
  it('an unknown zone, or targets that cannot be listed, are blocking', async () => {
    const z = setup([page([pt()])]); z.deps.listTargets = async () => list({ ...T, timezone: 'Nope/Zone' })
    expect((await runReconciliation(z.deps)).blocking).toBe(true)
    const l = setup([page([pt()])]); l.deps.listTargets = async () => { throw new Error('db down') }
    expect(await runReconciliation(l.deps)).toMatchObject({ blocking: true, error: 'list_targets_failed', applied: 0 })
  })
  it('only the failing account is cleared', async () => {
    const t2: ReconcileTarget = { accountId: 'acc-2', phoneNumberId: 'p2', wabaId: 'w2', timezone: TZ }
    const { deps, invalidate } = setup([page([pt()])])
    deps.listTargets = async () => list(T, t2)
    deps.fetchPage = async (t) => (t.accountId === 'acc-2' ? page([pt({ end: win.startEpoch + 1 })]) : page([pt()]))
    const s = await runReconciliation(deps)
    expect(s).toMatchObject({ applied: 1, failed: 1, blocking: false })
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(invalidate).toHaveBeenCalledWith(t2, '2026-11-01')
  })
})

describe('runCronPasses: reconciliation first, follow-ups only when evidence is safe', () => {
  const summary = (blocking: boolean): ReconcileSummary => ({ applied: 0, skipped: 0, failed: blocking ? 1 : 0, blocking, notReached: 0, unresolved: 0, results: [] })
  it('runs reconciliation before follow-ups', async () => {
    const order: string[] = []
    await runCronPasses({
      reconcile: async () => { order.push('reconcile'); return summary(false) },
      followups: async () => { order.push('followups'); return { sent: 0 } },
    })
    expect(order).toEqual(['reconcile', 'followups'])
  })
  it('skips follow-ups when evidence could not be cleared, or the pass crashed', async () => {
    const followups = vi.fn(async () => ({ sent: 1 }))
    expect((await runCronPasses({ reconcile: async () => summary(true), followups })).followups).toEqual({ skipped: 'quota_reconciliation_unsafe' })
    expect((await runCronPasses({ reconcile: async () => { throw new Error('x') }, followups })).followups).toEqual({ skipped: 'quota_reconciliation_unsafe' })
    expect(followups).not.toHaveBeenCalled()
  })
  it('runs follow-ups when reconciliation is off, and a follow-up error is contained', async () => {
    expect((await runCronPasses({ followups: async () => ({ sent: 2 }) })).followups).toEqual({ sent: 2 })
    expect((await runCronPasses({ followups: async () => { throw new Error('boom') } })).followups).toEqual({ error: 'boom' })
  })
})

describe('runReconciliation', () => {
  it('isolates accounts: a failing one changes nothing for the others, and nothing throws', async () => {
    const t2: ReconcileTarget = { accountId: 'acc-2', phoneNumberId: 'p2', wabaId: 'w2', timezone: TZ }
    const t3: ReconcileTarget = { accountId: 'acc-3', phoneNumberId: 'p3', wabaId: 'w3', timezone: TZ }
    const apply = vi.fn(async () => {})
    const deps: ReconcileDeps = {
      now: () => NOW, listTargets: async () => list(T, t2, t3), invalidateAccount: async () => {},
      displayNumber: async () => PHONE,
      readQuota: async () => null,
      invalidate: async () => {},
      fetchPage: async (t) => { if (t.accountId === 'acc-2') throw new Error('Graph 500 secret-token'); return page([pt()]) },
      apply,
    }
    const s = await runReconciliation(deps)
    expect(s).toMatchObject({ applied: 2, failed: 1, skipped: 0 })
    expect(apply.mock.calls.map((c) => (c as unknown[])[0])).toEqual([T, t3])
    expect(JSON.stringify(s)).not.toContain('secret-token')
    expect(s.results[1].outcome).toEqual({ status: 'failed', reason: 'error', invalidated: true })
  })
  it('a failed RPC is a failure, never a refresh', async () => {
    const { deps } = setup([page([pt()])])
    deps.apply = async () => { throw new Error('apply failed') }
    expect((await runReconciliation(deps)).failed).toBe(1)
  })
})

describe('QA-012 #3: eligible accounts are never silently omitted', () => {
  const unresolved = (...ids: string[]): TargetListing => ({ targets: [], unresolved: ids.map((accountId) => ({ accountId, reason: 'no_connected_config' })) })
  it('an eligible account without a usable connection is a failure and its evidence is cleared', async () => {
    const { deps, invalidateAccount } = setup([page([pt()])])
    deps.listTargets = async () => ({ targets: [T], unresolved: [{ accountId: 'acc-9', reason: 'token_unreadable' }] })
    const s = await runReconciliation(deps)
    expect(s).toMatchObject({ applied: 1, failed: 1, unresolved: 1, blocking: false })
    expect(invalidateAccount).toHaveBeenCalledWith('acc-9')
    expect(s.results.find((r) => r.accountId === 'acc-9')?.outcome).toEqual({ status: 'failed', reason: 'token_unreadable', invalidated: true })
  })
  it('if that evidence cannot be cleared the pass is blocking, so follow-ups are skipped', async () => {
    const { deps } = setup([page([pt()])])
    deps.listTargets = async () => unresolved('acc-9')
    deps.invalidateAccount = async () => { throw new Error('db') }
    const s = await runReconciliation(deps)
    expect(s.blocking).toBe(true)
    const followups = vi.fn(async () => ({ sent: 1 }))
    expect((await runCronPasses({ reconcile: async () => s, followups })).followups).toEqual({ skipped: 'quota_reconciliation_unsafe' })
    expect(followups).not.toHaveBeenCalled()
  })
  it('never touches another account while clearing one (scoped by that account id only)', async () => {
    const { deps, invalidateAccount } = setup([page([pt()])])
    deps.listTargets = async () => unresolved('acc-8', 'acc-9')
    await runReconciliation(deps)
    expect(invalidateAccount.mock.calls).toEqual([['acc-8'], ['acc-9']])
  })
  it('targets the time budget did not reach are reported as not_reached, never hidden', async () => {
    const ts = ['a', 'b', 'c'].map((n): ReconcileTarget => ({ ...T, accountId: 'acc-' + n, phoneNumberId: 'p' + n }))
    let clock = NOW.getTime()
    const { deps } = setup([page([pt()])])
    deps.now = () => new Date(clock)
    deps.budgetMs = 1000
    deps.listTargets = async () => list(...ts)
    deps.fetchPage = async () => { clock += 600; return page([pt({ end: REQUEST_END })]) } // 'now' moves, so coverage is checked at NOW below
    deps.readQuota = async () => null
    const s = await runReconciliation(deps)
    expect(s.notReached).toBeGreaterThan(0)
    expect(s.blocking).toBe(true) // QA-019: unreached accounts keep old evidence, so follow-ups must not run
    expect(s.results.filter((r) => r.outcome.status === 'skipped' && (r.outcome as { reason: string }).reason === 'not_reached')).toHaveLength(s.notReached)
    expect(s.results).toHaveLength(3)
  })
})

describe('reconciliation stays disabled by default', () => {
  it('only the exact value "true" switches it on', async () => {
    const { reconcileEnabled } = await import('./reconcile-deps')
    const prev = process.env.FOLLOWUP_RECONCILE_ENABLED
    try {
      delete process.env.FOLLOWUP_RECONCILE_ENABLED
      expect(reconcileEnabled()).toBe(false)
      for (const v of ['1', 'TRUE', 'yes', '']) { process.env.FOLLOWUP_RECONCILE_ENABLED = v; expect(reconcileEnabled()).toBe(false) }
      process.env.FOLLOWUP_RECONCILE_ENABLED = 'true'
      expect(reconcileEnabled()).toBe(true)
    } finally {
      if (prev === undefined) delete process.env.FOLLOWUP_RECONCILE_ENABLED; else process.env.FOLLOWUP_RECONCILE_ENABLED = prev
    }
  })
})

describe('QA-019: an unfinished pass blocks follow-ups, and cannot starve the same accounts', () => {
  const mk = (n: number) => Array.from({ length: n }, (_, i): ReconcileTarget => ({ ...T, accountId: 'acc-' + i, phoneNumberId: 'p' + i }))

  /** A pass whose budget is spent by slow accounts. `clock` advances 400 ms per Graph call. */
  function slowPass(targets: ReconcileTarget[], now = NOW.getTime()) {
    let clock = now
    const { deps } = setup([page([pt()])])
    deps.now = () => new Date(clock)
    deps.budgetMs = 1000
    deps.listTargets = async () => list(...targets)
    deps.readQuota = async () => null
    const reached: string[] = []
    deps.fetchPage = async (t) => { reached.push(t.accountId); clock += 400; return page([pt()]) }
    return { deps, reached }
  }

  it('blocking is true whenever notReached > 0, even when nothing else failed', async () => {
    const { deps } = slowPass(mk(6))
    const s = await runReconciliation(deps)
    expect(s.notReached).toBeGreaterThan(0)
    expect(s.failed).toBe(0)
    expect(s.blocking).toBe(true)
  })

  it('cron orchestration: follow-ups do not run after an unfinished reconciliation', async () => {
    const { deps } = slowPass(mk(6))
    const followups = vi.fn(async () => ({ sent: 1 }))
    const r = await runCronPasses({ reconcile: () => runReconciliation(deps), followups })
    expect(r.followups).toEqual({ skipped: 'quota_reconciliation_unsafe' })
    expect(followups).not.toHaveBeenCalled()
    expect((r.reconciliation as ReconcileSummary).notReached).toBeGreaterThan(0)
  })

  it('cron orchestration: a complete pass within budget lets follow-ups run', async () => {
    const { deps } = slowPass(mk(2)) // 2 x 400 ms < 1000 ms
    const followups = vi.fn(async () => ({ sent: 1 }))
    const r = await runCronPasses({ reconcile: () => runReconciliation(deps), followups })
    expect((r.reconciliation as ReconcileSummary).notReached).toBe(0)
    expect(followups).toHaveBeenCalledTimes(1)
    expect(r.followups).toEqual({ sent: 1 })
  })

  it('rotation is a pure permutation: nothing added, dropped or repeated', () => {
    const ts = mk(7)
    for (let m = 0; m < 20; m++) {
      const r = rotateTargets(ts, m * 60_000)
      expect([...r].sort((a, b) => a.accountId.localeCompare(b.accountId))).toEqual(ts)
    }
    expect(rotateTargets([], 5)).toEqual([])
  })

  it('repeated runs reach every account first in turn: slow accounts at the front cannot starve the rest', async () => {
    const ts = mk(6)
    const reachedEver = new Set<string>()
    const firstOf = new Set<string>()
    for (let minute = 0; minute < 6; minute++) {
      const { deps, reached } = slowPass(ts, Date.UTC(2026, 10, 10, 12, minute, 0))
      await runReconciliation(deps)
      firstOf.add(reached[0])
      reached.forEach((a) => reachedEver.add(a))
    }
    expect(firstOf.size).toBe(6) // every account led a run once
    expect(reachedEver.size).toBe(6)
  })
})

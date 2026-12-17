import { describe, expect, it, vi } from 'vitest'
import {
  FIRST_TIER_PERIOD, monthWindow, reconcileTarget, runReconciliation, verifyAnalytics,
  type ReconcileDeps, type ReconcileTarget,
} from './reconcile'

const TZ = 'America/Los_Angeles'
const NOW = new Date('2026-11-10T12:00:00Z')
const win = monthWindow(NOW, TZ)
const T: ReconcileTarget = { accountId: 'acc-1', phoneNumberId: 'p1', wabaId: 'w1', timezone: TZ }
const PHONE = '15550783881'

const pt = (over: Record<string, unknown> = {}) => ({
  start: win.startEpoch, end: win.nextStartEpoch, phone_number: PHONE,
  pricing_type: 'FREE_CUSTOMER_SERVICE', pricing_category: 'SERVICE', volume: 40, ...over,
})
const page = (points: unknown[], next?: string) => ({ pricing_analytics: { data: [{ data_points: points }], ...(next ? { paging: { next } } : {}) } })

function setup(pages: unknown[], opts: { quota?: { confirmed_free: number; reconciled_at: string | null } | null; display?: string | null } = {}) {
  let i = 0
  const apply = vi.fn(async () => {})
  const fetchPage = vi.fn(async () => pages[Math.min(i++, pages.length - 1)])
  const deps: ReconcileDeps = {
    now: () => NOW,
    listTargets: async () => [T],
    displayNumber: async () => (opts.display === undefined ? PHONE : opts.display),
    readQuota: async () => (opts.quota === undefined ? { confirmed_free: 10, reconciled_at: null } : opts.quota),
    fetchPage, apply,
  }
  return { deps, apply, fetchPage }
}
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
  const ok = (points: unknown[], confirmed = 10) => verifyAnalytics(points, win, PHONE, confirmed)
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
  it('accepts a phone written with formatting', () => {
    expect(verifyAnalytics([pt({ phone_number: '+1 555-078-3881' })], win, PHONE, 0)).toMatchObject({ freeServiceVolume: 40 })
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
    expect(await reconcileTarget(T, deps)).toEqual({ status: 'failed', reason })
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
    expect(await reconcileTarget(T, deps)).toEqual({ status: 'failed', reason: 'duplicate_row' })
    expect(apply).not.toHaveBeenCalled()
  })
  it('a paging loop and an endless cursor stop', async () => {
    const same = setup([page([pt()], NEXT), page([pt({ pricing_type: 'REGULAR' })], NEXT)])
    expect(await reconcileTarget(T, same.deps)).toEqual({ status: 'failed', reason: 'paging_loop' })
    let n = 0
    const endless = setup([])
    endless.deps.fetchPage = async () => page([pt({ pricing_category: `C${n}` })], `${NEXT}${n++}`)
    expect(await reconcileTarget(T, endless.deps)).toEqual({ status: 'failed', reason: 'too_many_pages' })
    expect(endless.apply).not.toHaveBeenCalled()
  })
  it('does not refresh freshness from data that disagrees with our own count', async () => {
    const { deps, apply } = setup([page([pt({ volume: 3 })])], { quota: { confirmed_free: 20, reconciled_at: null } })
    expect(await reconcileTarget(T, deps)).toEqual({ status: 'failed', reason: 'stale_or_incomplete' })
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
    expect(await reconcileTarget(T, a.deps)).toEqual({ status: 'failed', reason: 'display_number_unavailable' })
    expect(a.fetchPage).not.toHaveBeenCalled()
    const b = setup([page([pt()])])
    expect(await reconcileTarget({ ...T, timezone: 'Nope/Zone' }, b.deps)).toEqual({ status: 'failed', reason: 'unknown_timezone' })
    expect(b.fetchPage).not.toHaveBeenCalled()
  })
})

describe('runReconciliation', () => {
  it('isolates accounts: a failing one changes nothing for the others, and nothing throws', async () => {
    const t2: ReconcileTarget = { accountId: 'acc-2', phoneNumberId: 'p2', wabaId: 'w2', timezone: TZ }
    const t3: ReconcileTarget = { accountId: 'acc-3', phoneNumberId: 'p3', wabaId: 'w3', timezone: TZ }
    const apply = vi.fn(async () => {})
    const deps: ReconcileDeps = {
      now: () => NOW, listTargets: async () => [T, t2, t3],
      displayNumber: async () => PHONE,
      readQuota: async () => null,
      fetchPage: async (t) => { if (t.accountId === 'acc-2') throw new Error('Graph 500 secret-token'); return page([pt()]) },
      apply,
    }
    const s = await runReconciliation(deps)
    expect(s).toMatchObject({ applied: 2, failed: 1, skipped: 0 })
    expect(apply.mock.calls.map((c) => (c as unknown[])[0])).toEqual([T, t3])
    expect(JSON.stringify(s)).not.toContain('secret-token')
    expect(s.results[1].outcome).toEqual({ status: 'failed', reason: 'error' })
  })
  it('a failed RPC is a failure, never a refresh', async () => {
    const { deps } = setup([page([pt()])])
    deps.apply = async () => { throw new Error('apply failed') }
    expect((await runReconciliation(deps)).failed).toBe(1)
  })
})

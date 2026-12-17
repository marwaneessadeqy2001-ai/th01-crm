import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/lib/automations/admin-client', () => ({ supabaseAdmin: () => { throw new Error('not used: db is injected') } }))
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => { if (v.startsWith('bad:')) throw new Error('cannot decrypt'); return 'tok-' + v },
}))

import { LIST_PAGE, MAX_LIST_PAGES, reconcileDeps } from './reconcile-deps'
import { runCronPasses } from './cron-pass'
import { runReconciliation } from './reconcile'

type Row = Record<string, unknown>

/** In-memory PostgREST stand-in: eq / gt / in / not / order / limit, a server-side row cap, injected errors. */
function fakeDb(tables: Record<string, Row[]>, opts: { maxRows?: number; failTable?: string; failFromCall?: number } = {}) {
  const calls: { table: string; op: string; filters: string[]; payload?: Row }[] = []
  const counts: Record<string, number> = {}
  const from = (table: string) => {
    const n = (counts[table] = (counts[table] ?? 0) + 1)
    const filters: ((r: Row) => boolean)[] = []
    const names: string[] = []
    let order: string | null = null
    let limit = Infinity
    let update: Row | null = null
    const run = () => {
      if (opts.failTable === table && n >= (opts.failFromCall ?? 1)) return { data: null, error: { message: 'db down' } }
      calls.push({ table, op: update ? 'update' : 'select', filters: names, payload: update ?? undefined })
      let rows = (tables[table] ?? []).filter((r) => filters.every((f) => f(r)))
      if (update) { for (const r of rows) Object.assign(r, update); return { data: null, error: null } }
      if (order) rows = [...rows].sort((a, b) => String(a[order!]).localeCompare(String(b[order!])))
      rows = rows.slice(0, Math.min(limit, opts.maxRows ?? Infinity))
      return { data: rows.map((r) => ({ ...r })), error: null }
    }
    const q: Record<string, unknown> = {
      select: () => q,
      update: (p: Row) => { update = p; return q },
      eq: (c: string, v: unknown) => { names.push(`eq ${c}=${String(v)}`); filters.push((r) => r[c] === v); return q },
      gt: (c: string, v: string) => { names.push(`gt ${c}`); filters.push((r) => String(r[c]) > v); return q },
      in: (c: string, vs: unknown[]) => { names.push(`in ${c}`); filters.push((r) => vs.includes(r[c])); return q },
      not: (c: string, _op: string, v: unknown) => { names.push(`not ${c}`); filters.push((r) => r[c] !== v); return q },
      order: (c: string) => { order = c; return q },
      limit: (l: number) => { limit = l; return q },
      then: (resolve: (v: unknown) => unknown) => Promise.resolve(run()).then(resolve),
    }
    return q
  }
  return { db: { from } as unknown as SupabaseClient, calls, tables }
}

const id = (i: number) => `acc-${String(i).padStart(4, '0')}`
function world(n: number, broken: Record<number, 'none' | 'bad' | 'dup' | 'nowaba'> = {}) {
  const settings: Row[] = [], cfg: Row[] = []
  for (let i = 1; i <= n; i++) {
    settings.push({ account_id: id(i), timezone: 'UTC', enabled: true, quota_requires_reconciliation: true })
    const b = broken[i]
    if (b === 'none') continue
    cfg.push({ account_id: id(i), phone_number_id: `p${i}`, waba_id: b === 'nowaba' ? null : `w${i}`, access_token: b === 'bad' ? 'bad:x' : `t${i}`, status: 'connected' })
    if (b === 'dup') cfg.push({ account_id: id(i), phone_number_id: `p${i}b`, waba_id: `w${i}b`, access_token: `t${i}b`, status: 'connected' })
  }
  return { followup_settings: settings, whatsapp_config: cfg, messaging_quota: [] as Row[] }
}

describe('QA-012 #4: complete, deterministic account pagination', () => {
  it('51 eligible accounts: all 51 are listed (the old limit(50) dropped one)', async () => {
    const { db } = fakeDb(world(51))
    const l = await reconcileDeps(db).listTargets()
    expect(l.targets).toHaveLength(51)
    expect(l.unresolved).toEqual([])
    expect(l.targets.map((t) => t.accountId)).toEqual(Array.from({ length: 51 }, (_, i) => id(i + 1))) // ordered, no repeats
  })

  it('does not trust a short page: a server that caps responses below the page size still yields everything', async () => {
    const { db } = fakeDb(world(130), { maxRows: 20 })
    const l = await reconcileDeps(db).listTargets()
    expect(l.targets).toHaveLength(130)
    expect(new Set(l.targets.map((t) => t.accountId)).size).toBe(130)
  })

  it('only eligible accounts, and each account only ever gets its own connection', async () => {
    const w = world(3)
    w.followup_settings[1].enabled = false
    w.followup_settings[2].quota_requires_reconciliation = false
    const { db } = fakeDb(w)
    const l = await reconcileDeps(db).listTargets()
    expect(l.targets.map((t) => [t.accountId, t.phoneNumberId, t.wabaId])).toEqual([[id(1), 'p1', 'w1']])
  })

  it('a read error on any page fails the whole listing: never a partial list', async () => {
    const { db } = fakeDb(world(120), { failTable: 'followup_settings', failFromCall: 2 })
    await expect(reconcileDeps(db).listTargets()).rejects.toThrow('settings read failed')
    const c = fakeDb(world(5), { failTable: 'whatsapp_config' })
    await expect(reconcileDeps(c.db).listTargets()).rejects.toThrow('config read failed')
  })

  it('coverage beyond the safety cap is uncertain: the listing throws and the pass blocks follow-ups', async () => {
    const total = LIST_PAGE * MAX_LIST_PAGES + 1
    const { db } = fakeDb(world(total))
    const deps = reconcileDeps(db)
    await expect(deps.listTargets()).rejects.toThrow('too many accounts')
    const s = await runReconciliation(deps)
    expect(s).toMatchObject({ blocking: true, error: 'list_targets_failed' })
    const followups = vi.fn(async () => ({}))
    expect((await runCronPasses({ reconcile: async () => s, followups })).followups).toEqual({ skipped: 'quota_reconciliation_unsafe' })
    expect(followups).not.toHaveBeenCalled()
  }, 30_000)
})

describe('QA-012 #3: missing configuration and undecryptable tokens', () => {
  const broken = { 2: 'none', 3: 'bad', 4: 'dup', 5: 'nowaba' } as const

  it('every eligible account is a target or an explicit unresolved entry with a reason', async () => {
    const { db } = fakeDb(world(6, broken))
    const l = await reconcileDeps(db).listTargets()
    expect(l.targets.map((t) => t.accountId)).toEqual([id(1), id(6)])
    expect(l.unresolved).toEqual([
      { accountId: id(2), reason: 'no_connected_config' },
      { accountId: id(3), reason: 'token_unreadable' },
      { accountId: id(4), reason: 'ambiguous_config' },
      { accountId: id(5), reason: 'incomplete_config' },
    ])
    expect(l.targets.length + l.unresolved.length).toBe(6)
    expect(JSON.stringify(l)).not.toContain('bad:x') // never the token
  })

  it('their earlier evidence is cleared per account only, and good accounts are still processed', async () => {
    const w = world(6, broken)
    const now = '2026-11-09T00:00:00Z'
    w.messaging_quota.push(...[1, 2, 3, 6].map((i) => ({ account_id: id(i), phone_number_id: `p${i}`, period_start: '2026-11-01', reconciled_at: now })))
    const { db, calls } = fakeDb(w)
    const deps = reconcileDeps(db)
    const fetchPage = vi.fn(async () => ({ pricing_analytics: { data: [] } }))
    const s = await runReconciliation({ ...deps, fetchPage, displayNumber: async () => '15550001', readQuota: async () => null, invalidate: async () => {}, apply: async () => {} })
    expect(s.unresolved).toBe(3 + 1) // 2,3,4,5
    expect(s.failed).toBe(s.unresolved + 2) // plus the two good accounts failing on empty analytics in this stub
    expect(w.messaging_quota.find((r) => r.account_id === id(2))?.reconciled_at).toBeNull()
    expect(w.messaging_quota.find((r) => r.account_id === id(3))?.reconciled_at).toBeNull()
    expect(w.messaging_quota.find((r) => r.account_id === id(1))?.reconciled_at).toBe(now) // untouched by the account-level clear
    const upd = calls.filter((c) => c.op === 'update')
    expect(upd.every((c) => c.table === 'messaging_quota' && JSON.stringify(c.payload) === '{"reconciled_at":null}')).toBe(true)
    expect(upd.every((c) => c.filters.some((f) => f.startsWith('eq account_id=')))).toBe(true)
    expect(s.blocking).toBe(false) // cleared, so 078 blocks those accounts itself
  })

  it('an account-level clear that fails is blocking', async () => {
    const { db } = fakeDb(world(3, { 2: 'none' }), { failTable: 'messaging_quota' })
    const s = await runReconciliation({ ...reconcileDeps(db), displayNumber: async () => '1', readQuota: async () => null, invalidate: async () => {}, apply: async () => {}, fetchPage: async () => ({}) })
    expect(s.blocking).toBe(true)
  })
})

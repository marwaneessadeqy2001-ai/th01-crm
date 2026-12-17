import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { OPT_OUT_SOURCE, processUserPreferences } from './user-preferences'

type Row = Record<string, unknown>

function fakeDb(contacts: Row[], opts: { rpcError?: boolean; lookupError?: boolean } = {}) {
  const rpc = vi.fn(async () => ({ data: true, error: opts.rpcError ? { message: 'boom' } : null }))
  const from = (table: string) => {
    expect(table).toBe('contacts')
    const filters: ((r: Row) => boolean)[] = []
    const q = {
      select: () => q,
      eq: (c: string, v: unknown) => { filters.push((r) => r[c] === v); return q },
      in: (c: string, vs: unknown[]) => { filters.push((r) => vs.includes(r[c])); return q },
      maybeSingle: async () => (opts.lookupError ? { data: null, error: { message: 'x' } } : { data: contacts.find((r) => filters.every((f) => f(r))) ?? null, error: null }),
      then: (resolve: (v: unknown) => unknown) => Promise.resolve(opts.lookupError ? { data: null, error: { message: 'x' } } : { data: contacts.filter((r) => filters.every((f) => f(r))), error: null }).then(resolve),
    }
    return q
  }
  return { db: { from, rpc } as unknown as SupabaseClient, rpc }
}

const stop = (over: Row = {}) => ({ wa_id: '212611223344', category: 'marketing_messages', value: 'stop', detail: 'User requested to stop marketing messages', timestamp: '1', ...over })
const wrap = (...u: unknown[]) => ({ messaging_product: 'whatsapp', user_preferences: u })
const C1 = { id: 'c1', account_id: 'acc-1', phone: '+212611223344', phone_normalized: '212611223344', wa_user_id: 'BSUID1' }

describe('processUserPreferences', () => {
  it('records an opt-out for a stop, through followup_opt_out_set, as the system', async () => {
    const { db, rpc } = fakeDb([C1])
    expect(await processUserPreferences(db, 'acc-1', wrap(stop()))).toEqual({ optedOut: 1, ignored: 0, unmatched: 0, failed: 0 })
    expect(rpc).toHaveBeenCalledWith('followup_opt_out_set', { p_account: 'acc-1', p_contact: 'c1', p_source: OPT_OUT_SOURCE, p_role: 'system', p_actor_id: null })
  })

  it('never clears an opt-out on resume: only a person can', async () => {
    const { db, rpc } = fakeDb([C1])
    const r = await processUserPreferences(db, 'acc-1', wrap(stop({ value: 'resume' })))
    expect(r).toEqual({ optedOut: 0, ignored: 1, unmatched: 0, failed: 0 })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('ignores other categories and malformed entries', async () => {
    const { db, rpc } = fakeDb([C1])
    const r = await processUserPreferences(db, 'acc-1', wrap(stop({ category: 'utility' }), null, 'x', { wa_id: '212611223344' }, stop({ value: 'STOP' })))
    expect(r.ignored).toBe(5)
    expect(rpc).not.toHaveBeenCalled()
    expect(await processUserPreferences(db, 'acc-1', null)).toEqual({ optedOut: 0, ignored: 0, unmatched: 0, failed: 0 })
    expect(await processUserPreferences(db, 'acc-1', { user_preferences: 'nope' })).toEqual({ optedOut: 0, ignored: 0, unmatched: 0, failed: 0 })
  })

  it('finds the contact by business-scoped user id when there is no phone', async () => {
    const { db, rpc } = fakeDb([C1])
    const r = await processUserPreferences(db, 'acc-1', wrap(stop({ wa_id: undefined, user_id: 'BSUID1' })))
    expect(r.optedOut).toBe(1)
    expect(rpc).toHaveBeenCalledWith('followup_opt_out_set', expect.objectContaining({ p_contact: 'c1' }))
  })

  it('stays inside the account: another account\'s contact is never touched', async () => {
    const { db, rpc } = fakeDb([{ ...C1, account_id: 'acc-2' }])
    expect(await processUserPreferences(db, 'acc-1', wrap(stop(), stop({ wa_id: undefined, user_id: 'BSUID1' })))).toEqual({ optedOut: 0, ignored: 0, unmatched: 2, failed: 0 })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('an unknown customer is reported unmatched, never created', async () => {
    const { db, rpc } = fakeDb([])
    expect((await processUserPreferences(db, 'acc-1', wrap(stop()))).unmatched).toBe(1)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('database failures are counted, never thrown, and do not stop the rest', async () => {
    const bad = fakeDb([C1], { rpcError: true })
    expect(await processUserPreferences(bad.db, 'acc-1', wrap(stop(), stop()))).toMatchObject({ optedOut: 0, failed: 2 })
    const lookup = fakeDb([C1], { lookupError: true })
    expect(await processUserPreferences(lookup.db, 'acc-1', wrap(stop({ wa_id: undefined, user_id: 'BSUID1' })))).toMatchObject({ failed: 1 })
  })

  it('a repeated stop calls the idempotent SQL again and is still counted once per entry', async () => {
    const { db, rpc } = fakeDb([C1])
    await processUserPreferences(db, 'acc-1', wrap(stop()))
    await processUserPreferences(db, 'acc-1', wrap(stop()))
    expect(rpc).toHaveBeenCalledTimes(2)
  })
})

describe('T-015 reliability (mocked failures)', () => {
  type Row2 = Record<string, unknown>
  /** Fails the first N contact lookups and the first M opt-out writes with RETURNED errors. */
  function flaky(contacts: Row2[], o: { lookupFails?: number; writeFails?: number; failLookupNumber?: number } = {}) {
    let lookupFails = o.lookupFails ?? 0
    let lookups = 0
    let writeFails = o.writeFails ?? 0
    const rpc = vi.fn(async () => (writeFails-- > 0 ? { data: null, error: { message: 'write failed' } } : { data: true, error: null }))
    const from = () => {
      const filters: ((r: Row2) => boolean)[] = []
      const bad = () => ++lookups === o.failLookupNumber || lookupFails-- > 0
      const q = {
        select: () => q,
        eq: (c: string, v: unknown) => { filters.push((r) => r[c] === v); return q },
        in: (c: string, vs: unknown[]) => { filters.push((r) => vs.includes(r[c])); return q },
        maybeSingle: async () => (bad() ? { data: null, error: { message: 'x' } } : { data: contacts.find((r) => filters.every((f) => f(r))) ?? null, error: null }),
        then: (resolve: (v: unknown) => unknown) => Promise.resolve(bad() ? { data: null, error: { message: 'x' } } : { data: contacts.filter((r) => filters.every((f) => f(r))), error: null }).then(resolve),
      }
      return q
    }
    return { db: { from, rpc } as unknown as SupabaseClient, rpc }
  }
  const sleep = vi.fn(async () => {})

  it('a phone lookup error is a failure, not unmatched, and nothing is written', async () => {
    const { db, rpc } = flaky([C1], { lookupFails: 99 })
    expect(await processUserPreferences(db, 'acc-1', wrap(stop()), { attempts: 1, sleep })).toEqual({ optedOut: 0, ignored: 0, unmatched: 0, failed: 1 })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('a business-scoped id lookup error is a failure too', async () => {
    const { db } = flaky([C1], { lookupFails: 99 })
    const r = await processUserPreferences(db, 'acc-1', wrap({ user_id: 'BSUID1', category: 'marketing_messages', value: 'stop' }), { attempts: 1, sleep })
    expect(r).toMatchObject({ failed: 1, unmatched: 0 })
  })

  it('a user-id lookup error after a phone miss is not hidden as unmatched', async () => {
    const control = flaky([])
    expect(await processUserPreferences(control.db, 'acc-1', wrap(stop({ user_id: 'BSUID9' })), { attempts: 1, sleep })).toMatchObject({ unmatched: 1, failed: 0 })
    const { db } = flaky([], { failLookupNumber: 2 }) // the second lookup is the user-id one
    expect(await processUserPreferences(db, 'acc-1', wrap(stop({ user_id: 'BSUID9' })), { attempts: 1, sleep })).toMatchObject({ failed: 1, unmatched: 0 })
  })

  it('a transient lookup error is retried and then recorded once', async () => {
    const { db, rpc } = flaky([C1], { lookupFails: 2 })
    expect(await processUserPreferences(db, 'acc-1', wrap(stop()), { sleep })).toEqual({ optedOut: 1, ignored: 0, unmatched: 0, failed: 0 })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(sleep).toHaveBeenCalled()
  })

  it('a transient write error is retried with the identical idempotent call', async () => {
    const { db, rpc } = flaky([C1], { writeFails: 2 })
    expect(await processUserPreferences(db, 'acc-1', wrap(stop()), { sleep })).toMatchObject({ optedOut: 1, failed: 0 })
    expect(rpc).toHaveBeenCalledTimes(3)
    const calls = rpc.mock.calls as unknown as unknown[][]
    expect(new Set(calls.map((c) => JSON.stringify(c))).size).toBe(1)
  })

  it('a write that never succeeds is reported as failed after the attempts, not as opted out', async () => {
    const { db, rpc } = flaky([C1], { writeFails: 99 })
    expect(await processUserPreferences(db, 'acc-1', wrap(stop()), { sleep })).toEqual({ optedOut: 0, ignored: 0, unmatched: 0, failed: 1 })
    expect(rpc).toHaveBeenCalledTimes(3)
  })

  it('an expired deadline starts nothing: no lookup, no write, entry counted failed', async () => {
    const { db, rpc } = flaky([C1], { writeFails: 99 })
    const r = await processUserPreferences(db, 'acc-1', wrap(stop()), { sleep, deadline: Date.now() - 1 })
    expect(r).toEqual({ optedOut: 0, ignored: 0, unmatched: 0, failed: 1 })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('one failing entry does not stop the others', async () => {
    const { db } = flaky([C1, { ...C1, id: 'c2', phone: '+212622334455', phone_normalized: '212622334455', wa_user_id: 'B2' }], { writeFails: 3 })
    const r = await processUserPreferences(db, 'acc-1', wrap(stop(), stop({ wa_id: '212622334455' }), stop({ wa_id: '212600000000' })), { sleep })
    expect(r).toEqual({ optedOut: 1, ignored: 0, unmatched: 1, failed: 1 })
  })

  /** A db whose every call takes `ms`, always fails, and records when each call STARTED. */
  function slowFailing(ms: number, hang = false) {
    const started: number[] = []
    const wait = () => (hang ? new Promise<never>(() => {}) : new Promise((r) => setTimeout(r, ms)))
    const q: Record<string, unknown> = {}
    q.select = () => q
    q.eq = () => q
    q.in = () => q
    q.maybeSingle = async () => { started.push(Date.now()); await wait(); return { data: null, error: { message: 'x' } } }
    q.then = (resolve: (v: unknown) => unknown) => { started.push(Date.now()); return wait().then(() => ({ data: null, error: { message: 'x' } })).then(resolve) }
    const db = { from: () => q, rpc: async () => { started.push(Date.now()); await wait(); return { data: null, error: { message: 'x' } } } } as unknown as SupabaseClient
    return { db, started }
  }

  it('shared budget: no attempt starts after the deadline, however many retries are allowed', async () => {
    const { db, started } = slowFailing(40)
    const deadline = Date.now() + 100
    const r = await processUserPreferences(db, 'acc-1', wrap(stop()), { attempts: 10, sleep: async () => {}, deadline })
    expect(r.failed).toBe(1)
    expect(started.length).toBeGreaterThan(0)
    expect(started.every((t) => t <= deadline)).toBe(true)
  })

  it('the first attempt of a LATER entry is also refused once the budget is spent', async () => {
    const { db, started } = slowFailing(60)
    const deadline = Date.now() + 70
    const r = await processUserPreferences(db, 'acc-1', wrap(stop(), stop({ wa_id: '212622334455' }), stop({ wa_id: '212633445566' })), { attempts: 3, sleep: async () => {}, deadline })
    expect(r.failed).toBe(3) // unfinished entries are failures, so the webhook answers 503
    expect(started.every((t) => t <= deadline)).toBe(true)
    expect(started.length).toBeLessThanOrEqual(2) // only the first entry got to try
  })

  it('a hung request is abandoned at the deadline instead of blocking the webhook', async () => {
    const { db } = slowFailing(0, true)
    const t0 = Date.now()
    const r = await processUserPreferences(db, 'acc-1', wrap(stop()), { deadline: t0 + 60 })
    expect(r.failed).toBe(1)
    expect(Date.now() - t0).toBeLessThan(1000)
  })

  it('no pause is started that would end after the deadline', async () => {
    const { db, rpc } = flaky([C1], { writeFails: 99 })
    const sleeps = vi.fn(async () => {})
    const r = await processUserPreferences(db, 'acc-1', wrap(stop()), { sleep: sleeps, deadline: Date.now() + 100 }) // first pause is 150 ms
    expect(r.failed).toBe(1)
    expect(sleeps).not.toHaveBeenCalled()
    expect(rpc).toHaveBeenCalledTimes(1)
  })
})


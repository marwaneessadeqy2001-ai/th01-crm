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

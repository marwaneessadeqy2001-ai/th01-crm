import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  applyMessageStatus,
  applyPendingMessageStatuses,
  parseMessagePricing,
  replayPendingMessageStatuses,
  type IncomingMessageStatus,
} from './message-status-sync'

type Row = Record<string, unknown>

function fakeDb(
  tables: Record<string, Row[]>,
  fail?: (table: string, patch: Row) => boolean,
  // Returns a Supabase-style `{ error }` (nothing is thrown) for a whole read or delete.
  failOp?: (table: string, kind: 'select' | 'update' | 'delete') => boolean,
) {
  const columnOf = (column: string) =>
    column === 'conversations.account_id' ? 'account_id' : column

  function query(table: string) {
    const filters: ((row: Row) => boolean)[] = []
    let action: { kind: 'select' | 'update' | 'delete'; patch?: Row } = { kind: 'select' }
    const rows = () => (tables[table] ??= [])
    const matching = () => rows().filter((row) => filters.every((f) => f(row)))

    const builder = {
      select() {
        return builder
      },
      update(patch: Row) {
        action = { kind: 'update', patch }
        return builder
      },
      delete() {
        action = { kind: 'delete' }
        return builder
      },
      upsert(row: Row, options: { onConflict: string }) {
        if (fail?.(table, row)) return Promise.resolve({ error: { message: 'mock error' } })
        const keys = options.onConflict.split(',')
        const exists = rows().some((r) => keys.every((k) => r[k] === row[k]))
        if (!exists) rows().push({ created_at: new Date().toISOString(), ...row })
        return Promise.resolve({ error: null })
      },
      eq(column: string, value: unknown) {
        filters.push((row) => row[columnOf(column)] === value)
        return builder
      },
      is(column: string, value: null) {
        filters.push((row) => (row[column] ?? null) === value)
        return builder
      },
      neq(column: string, value: unknown) {
        filters.push((row) => row[columnOf(column)] !== value)
        return builder
      },
      in(column: string, values: unknown[]) {
        filters.push((row) => values.includes(row[columnOf(column)]))
        return builder
      },
      lt(column: string, value: string) {
        filters.push((row) => String(row[column]) < value)
        return builder
      },
      then(resolve: (result: { data: Row[] | null; error: null | { message: string } }) => unknown) {
        if (failOp?.(table, action.kind)) {
          return Promise.resolve({ data: null, error: { message: 'mock error' } }).then(resolve)
        }
        if (action.kind === 'update' && fail?.(table, action.patch ?? {})) {
          return Promise.resolve({ data: [], error: { message: 'mock error' } }).then(resolve)
        }
        const hit = matching()
        if (action.kind === 'update') hit.forEach((row) => Object.assign(row, action.patch))
        if (action.kind === 'delete') tables[table] = rows().filter((row) => !hit.includes(row))
        return Promise.resolve({ data: hit.map((row) => ({ ...row })), error: null }).then(resolve)
      },
    }
    return builder
  }

  return { from: query } as unknown as SupabaseClient
}

const status = (overrides: Partial<IncomingMessageStatus> = {}): IncomingMessageStatus => ({
  wamid: 'wamid.1',
  status: 'delivered',
  failure: null,
  statusAt: '2026-10-16T10:00:00.000Z',
  ...overrides,
})

function message(overrides: Row = {}): Row {
  return {
    id: 'm1',
    conversation_id: 'c1',
    account_id: 'acc-1',
    message_id: 'wamid.1',
    status: 'sent',
    ...overrides,
  }
}

describe('applyMessageStatus', () => {
  it('advances the row and reports it', async () => {
    const tables = { messages: [message()] }
    const advanced = await applyMessageStatus(fakeDb(tables), 'acc-1', status())
    expect(advanced).toEqual([{ id: 'm1', conversation_id: 'c1', account_id: 'acc-1', message_id: 'wamid.1', status: 'delivered' }])
    expect(tables.messages[0].status).toBe('delivered')
  })

  it('ignores a delivered that arrives after read', async () => {
    const tables = { messages: [message({ status: 'read' })] }
    const advanced = await applyMessageStatus(fakeDb(tables), 'acc-1', status())
    expect(advanced).toEqual([])
    expect(tables.messages[0].status).toBe('read')
  })

  it('ignores a failed that arrives after read, keeping error columns empty', async () => {
    const tables = { messages: [message({ status: 'read' })] }
    await applyMessageStatus(
      fakeDb(tables),
      'acc-1',
      status({ status: 'failed', failure: { code: 131049, title: 'x', details: null } }),
    )
    expect(tables.messages[0].status).toBe('read')
    expect(tables.messages[0]).not.toHaveProperty('error_code')
  })

  it('stores the failure reason alongside a valid failed status', async () => {
    const tables = { messages: [message()] }
    await applyMessageStatus(
      fakeDb(tables),
      'acc-1',
      status({ status: 'failed', failure: { code: 131049, title: 'Blocked', details: 'd' } }),
    )
    expect(tables.messages[0]).toMatchObject({
      status: 'failed',
      error_code: 131049,
      error_title: 'Blocked',
      error_details: 'd',
    })
  })

  it('never touches the same wamid in another account', async () => {
    const tables = {
      messages: [message(), message({ id: 'm2', conversation_id: 'c2', account_id: 'acc-2' })],
    }
    await applyMessageStatus(fakeDb(tables), 'acc-1', status({ status: 'read' }))
    expect(tables.messages[0].status).toBe('read')
    expect(tables.messages[1].status).toBe('sent')
  })

  it('parks a status whose message row does not exist yet', async () => {
    const tables: Record<string, Row[]> = { messages: [] }
    const advanced = await applyMessageStatus(fakeDb(tables), 'acc-1', status({ status: 'failed' }))
    expect(advanced).toEqual([])
    expect(tables.pending_message_statuses).toEqual([
      expect.objectContaining({ account_id: 'acc-1', wamid: 'wamid.1', status: 'failed' }),
    ])
  })

  it('prunes parked statuses older than a day', async () => {
    const tables: Record<string, Row[]> = {
      messages: [],
      pending_message_statuses: [
        { account_id: 'acc-1', wamid: 'wamid.old', status: 'sent', created_at: '2000-01-01T00:00:00.000Z' },
      ],
    }
    await applyMessageStatus(fakeDb(tables), 'acc-1', status())
    expect(tables.pending_message_statuses.map((r) => r.wamid)).toEqual(['wamid.1'])
  })

  it('drops statuses outside the messages CHECK constraint', async () => {
    const tables: Record<string, Row[]> = { messages: [] }
    await applyMessageStatus(fakeDb(tables), 'acc-1', status({ status: 'deleted' }))
    expect(tables.pending_message_statuses).toBeUndefined()
  })
})

describe('applyPendingMessageStatuses', () => {
  it('applies a parked failure once the row is inserted, then clears it', async () => {
    const tables: Record<string, Row[]> = {
      messages: [message()],
      pending_message_statuses: [
        { account_id: 'acc-1', wamid: 'wamid.1', status: 'failed', error_code: 131026, error_title: 'Undeliverable', error_details: null },
      ],
    }
    await applyPendingMessageStatuses(fakeDb(tables), 'acc-1', 'wamid.1')
    expect(tables.messages[0]).toMatchObject({ status: 'failed', error_code: 131026 })
    expect(tables.pending_message_statuses).toEqual([])
  })

  it('folds several parked statuses forward-only', async () => {
    const tables: Record<string, Row[]> = {
      messages: [message()],
      pending_message_statuses: [
        { account_id: 'acc-1', wamid: 'wamid.1', status: 'read', error_code: null },
        { account_id: 'acc-1', wamid: 'wamid.1', status: 'delivered', error_code: null },
      ],
    }
    await applyPendingMessageStatuses(fakeDb(tables), 'acc-1', 'wamid.1')
    expect(tables.messages[0].status).toBe('read')
  })

  it('leaves another account’s parked status alone', async () => {
    const tables: Record<string, Row[]> = {
      messages: [message()],
      pending_message_statuses: [{ account_id: 'acc-2', wamid: 'wamid.1', status: 'read', error_code: null }],
    }
    await applyPendingMessageStatuses(fakeDb(tables), 'acc-1', 'wamid.1')
    expect(tables.messages[0].status).toBe('sent')
    expect(tables.pending_message_statuses).toHaveLength(1)
  })
})

describe('parseMessagePricing', () => {
  it('reads type, category, subtype and pricing_model', () => {
    expect(
      parseMessagePricing({ billable: false, pricing_model: 'PMP', type: 'free_customer_service', category: 'service', subtype: 'free_tier' }),
    ).toEqual({ type: 'free_customer_service', category: 'service', subtype: 'free_tier', model: 'PMP' })
  })

  it('keeps a partial object with the missing fields null', () => {
    expect(parseMessagePricing({ category: 'service' })).toEqual({ type: null, category: 'service', subtype: null, model: null })
  })

  it('returns null for absent, non-object, empty or malformed pricing', () => {
    for (const bad of [undefined, null, 'x', 5, [], {}, { type: 7, category: '  ', subtype: {}, pricing_model: 'x'.repeat(65) }]) {
      expect(parseMessagePricing(bad)).toBeNull()
    }
  })
})

describe('pricing on status updates', () => {
  const pricing = { type: 'free_customer_service', category: 'service', subtype: 'free_tier', model: 'PMP' }

  it('stores pricing on the message in the same update as the status', async () => {
    const tables = { messages: [message()] }
    await applyMessageStatus(fakeDb(tables), 'acc-1', status({ pricing }))
    expect(tables.messages[0]).toMatchObject({
      status: 'delivered',
      pricing_type: 'free_customer_service',
      pricing_category: 'service',
      pricing_subtype: 'free_tier',
      pricing_model: 'PMP',
    })
  })

  it('a status without pricing leaves stored pricing and adds no pricing columns', async () => {
    const tables = { messages: [message({ pricing_subtype: 'free_tier' })] }
    await applyMessageStatus(fakeDb(tables), 'acc-1', status({ status: 'read' }))
    expect(tables.messages[0]).toMatchObject({ status: 'read', pricing_subtype: 'free_tier' })
    expect(tables.messages[0]).not.toHaveProperty('pricing_type')
  })

  it.each(['read', 'delivered'])('enriches %s without regression or fan-out', async (current) => {
    const tables = { messages: [message({ status: current }), message({ id: 'other', account_id: 'acc-2' })] }
    const db = fakeDb(tables)
    for (const stage of ['delivered', 'sent', 'delivered']) {
      expect(await applyMessageStatus(db, 'acc-1', status({ status: stage, pricing }))).toEqual([])
    }
    expect(tables.messages[0]).toMatchObject({ status: current, pricing_subtype: 'free_tier' })
    expect(tables.messages[1]).not.toHaveProperty('pricing_type')
  })

  it('preserves existing evidence while advancing with partial overlap', async () => {
    const tables = { messages: [message({ pricing_model: 'original' })] }
    expect(await applyMessageStatus(fakeDb(tables), 'acc-1', status({ pricing }))).toHaveLength(1)
    expect(tables.messages[0]).toMatchObject({ status: 'delivered', pricing_model: 'original', pricing_subtype: 'free_tier' })
  })

  it('reports one transition when competing updates supply complementary fields', async () => {
    const tables = { messages: [message()] }
    const db = fakeDb(tables)
    const results = await Promise.all([status(), status({ pricing })].map((event) =>
      applyMessageStatus(db, 'acc-1', event)))
    expect(results.flat()).toHaveLength(1)
    expect(tables.messages[0]).toMatchObject({ status: 'delivered', pricing_subtype: 'free_tier' })
  })

  it('enriches duplicate parked events and folds them into an already read message', async () => {
    const tables: Record<string, Row[]> = {}
    const db = fakeDb(tables)
    await applyMessageStatus(db, 'acc-1', status())
    await applyMessageStatus(db, 'acc-2', status())
    await applyMessageStatus(db, 'acc-1', status({ pricing: parseMessagePricing({ subtype: 'free_tier' }) }))
    await applyMessageStatus(db, 'acc-1', status({ status: 'read', pricing: parseMessagePricing({ category: 'service' }) }))
    tables.messages = [message({ status: 'read' })]
    expect(await applyPendingMessageStatuses(db, 'acc-1', 'wamid.1')).toEqual([])
    expect(tables.messages[0]).toMatchObject({ status: 'read', pricing_subtype: 'free_tier', pricing_category: 'service' })
    expect(tables.pending_message_statuses).toHaveLength(1)
    expect(tables.pending_message_statuses[0]).not.toHaveProperty('pricing_subtype')
  })

  it('parks pricing with an early status, and omits pricing keys when there is none', async () => {
    const tables: Record<string, Row[]> = {}
    await applyMessageStatus(fakeDb(tables), 'acc-1', status({ pricing }))
    await applyMessageStatus(fakeDb(tables), 'acc-1', status({ wamid: 'wamid.2', status: 'sent' }))
    expect(tables.pending_message_statuses[0]).toMatchObject({ wamid: 'wamid.1', pricing_subtype: 'free_tier', pricing_model: 'PMP' })
    expect(tables.pending_message_statuses[1]).not.toHaveProperty('pricing_type')
  })

  it('applies parked pricing when the row appears, preferring the applied status', async () => {
    const tables: Record<string, Row[]> = {
      messages: [message()],
      pending_message_statuses: [
        { account_id: 'acc-1', wamid: 'wamid.1', status: 'sent', pricing_type: 'regular', pricing_category: 'utility' },
        { account_id: 'acc-1', wamid: 'wamid.1', status: 'delivered', pricing_type: 'free_customer_service', pricing_subtype: 'free_tier' },
      ],
    }
    await applyPendingMessageStatuses(fakeDb(tables), 'acc-1', 'wamid.1')
    expect(tables.messages[0]).toMatchObject({ status: 'delivered', pricing_type: 'free_customer_service', pricing_subtype: 'free_tier' })
    expect(tables.messages[0]).not.toHaveProperty('pricing_category')
  })

  it('falls back to parked pricing from another status when the applied one has none', async () => {
    const tables: Record<string, Row[]> = {
      messages: [message()],
      pending_message_statuses: [
        { account_id: 'acc-1', wamid: 'wamid.1', status: 'sent', pricing_type: 'free_customer_service' },
        { account_id: 'acc-1', wamid: 'wamid.1', status: 'delivered', error_code: null },
      ],
    }
    await applyPendingMessageStatuses(fakeDb(tables), 'acc-1', 'wamid.1')
    expect(tables.messages[0]).toMatchObject({ status: 'delivered', pricing_type: 'free_customer_service' })
  })
})

describe('pricing write failures', () => {
  const pricing = parseMessagePricing({ subtype: 'free_tier', category: 'service' })
  const priced = (_table: string, patch: Row) => Object.keys(patch).some((key) => key.startsWith('pricing_'))

  it.each(['returned', 'thrown'])('keeps the read transition on %s pricing errors', async (mode) => {
    const tables = { messages: [message({ status: 'delivered' })] }
    const db = fakeDb(tables, (table, patch) => {
      if (!priced(table, patch)) return false
      if (mode === 'thrown') throw new Error('transport details')
      return true
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const event = status({ status: 'read', pricing })
      expect(await applyMessageStatus(db, 'acc-1', event)).toHaveLength(1)
      expect(tables.messages[0].status).toBe('read')
      expect(await applyMessageStatus(db, 'acc-1', event)).toEqual([])
      expect(log).toHaveBeenCalled()
      expect(JSON.stringify(log.mock.calls)).not.toContain('transport details')
    } finally {
      log.mockRestore()
    }
  })

  it('reports a successful transition even when late enrichment of another row fails', async () => {
    const tables = { messages: [message(), message({ id: 'm2', status: 'read' })] }
    const db = fakeDb(tables, (table, patch) => !patch.status && priced(table, patch))
    const result = await applyMessageStatus(db, 'acc-1', status({ pricing }))
    expect(result.map((row) => row.id)).toEqual(['m1'])
    expect(tables.messages.map((row) => row.status)).toEqual(['delivered', 'read'])
  })

  it('parks the original failure without pricing when the priced insert fails', async () => {
    const tables: Record<string, Row[]> = {}
    const db = fakeDb(tables, priced)
    await applyMessageStatus(db, 'acc-1', status({
      status: 'failed', pricing, failure: { code: 123, title: 'test', details: null },
    }))
    expect(tables.pending_message_statuses[0]).toMatchObject({ status: 'failed', error_code: 123 })
    tables.messages = [message()]
    expect(await applyPendingMessageStatuses(db, 'acc-1', 'wamid.1')).toHaveLength(1)
    expect(tables.messages[0]).toMatchObject({ status: 'failed', error_code: 123 })
  })

  it('retains parked evidence if even the unpriced transition fails', async () => {
    const tables: Record<string, Row[]> = {}
    await applyMessageStatus(fakeDb(tables), 'acc-1', status({ pricing }))
    tables.messages = [message()]
    const db = fakeDb(tables, (table) => table === 'messages')
    expect(await applyPendingMessageStatuses(db, 'acc-1', 'wamid.1')).toEqual([])
    expect(tables.pending_message_statuses).toHaveLength(1)
    expect(await applyPendingMessageStatuses(fakeDb(tables), 'acc-1', 'wamid.1')).toHaveLength(1)
    expect(tables.pending_message_statuses).toHaveLength(0)
  })
})

// QA-008: a replay must say whether it worked. A returned Supabase error is not "nothing to do".
describe('replayPendingMessageStatuses', () => {
  const parked = (over: Row = {}): Row => ({ account_id: 'acc-1', wamid: 'wamid.1', status: 'delivered', created_at: new Date().toISOString(), ...over })
  const flag = { on: true }

  it('nothing parked is a success, not a failure', async () => {
    const r = await replayPendingMessageStatuses(fakeDb({ messages: [message()] }), 'acc-1', 'wamid.1')
    expect(r).toEqual({ advanced: [], pending: 0, failures: [] })
  })

  it('applies a parked status once, clears it, and a repeat is a no-op', async () => {
    const tables = { messages: [message()], pending_message_statuses: [parked()] }
    const db = fakeDb(tables)
    const r = await replayPendingMessageStatuses(db, 'acc-1', 'wamid.1')
    expect(r).toMatchObject({ pending: 1, failures: [] })
    expect(r.advanced).toHaveLength(1)
    expect(tables.messages[0].status).toBe('delivered')
    expect(tables.pending_message_statuses).toHaveLength(0)
    expect(await replayPendingMessageStatuses(db, 'acc-1', 'wamid.1')).toEqual({ advanced: [], pending: 0, failures: [] })
  })

  it('a returned error on the parked-status lookup is reported, and the legacy wrapper still returns []', async () => {
    const tables = { messages: [message()], pending_message_statuses: [parked()] }
    const db = fakeDb(tables, undefined, (t, k) => t === 'pending_message_statuses' && k === 'select')
    expect(await replayPendingMessageStatuses(db, 'acc-1', 'wamid.1')).toEqual({ advanced: [], pending: 0, failures: ['early status lookup'] })
    expect(await applyPendingMessageStatuses(db, 'acc-1', 'wamid.1')).toEqual([])
    expect(tables.messages[0].status).toBe('sent')
  })

  it('a returned error on the message lookup is reported and the parked status is kept', async () => {
    const tables = { messages: [message()], pending_message_statuses: [parked()] }
    const r = await replayPendingMessageStatuses(fakeDb(tables, undefined, (t, k) => t === 'messages' && k === 'select'), 'acc-1', 'wamid.1')
    expect(r).toMatchObject({ pending: 1, advanced: [], failures: ['message lookup'] })
    expect(tables.pending_message_statuses).toHaveLength(1)
  })

  it('parked statuses with no message row are reported, not silently dropped', async () => {
    const tables = { messages: [], pending_message_statuses: [parked()] }
    const r = await replayPendingMessageStatuses(fakeDb(tables), 'acc-1', 'wamid.1')
    expect(r).toMatchObject({ pending: 1, failures: ['message not found'] })
    expect(tables.pending_message_statuses).toHaveLength(1)
  })

  it('a returned error on the status write is reported, evidence is kept, and the repeat applies it exactly once', async () => {
    const tables = { messages: [message()], pending_message_statuses: [parked()] }
    const db = fakeDb(tables, (t, patch) => flag.on && t === 'messages' && 'status' in patch)
    flag.on = true
    const first = await replayPendingMessageStatuses(db, 'acc-1', 'wamid.1')
    expect(first.failures).toContain('message status')
    expect(first.advanced).toEqual([])
    expect(tables.messages[0].status).toBe('sent')
    expect(tables.pending_message_statuses).toHaveLength(1)
    flag.on = false
    const second = await replayPendingMessageStatuses(db, 'acc-1', 'wamid.1')
    expect(second.failures).toEqual([])
    expect(second.advanced).toHaveLength(1)
    const third = await replayPendingMessageStatuses(db, 'acc-1', 'wamid.1')
    expect(third).toEqual({ advanced: [], pending: 0, failures: [] })
    expect(tables.messages[0].status).toBe('delivered')
  })

  it('a returned error while filling pricing keeps the parked evidence; the retry restores it; a third replay is a no-op', async () => {
    const pricingRow = parked({ status: 'read', pricing_subtype: 'free_tier' })
    const tables = { messages: [message({ status: 'read' })], pending_message_statuses: [pricingRow] }
    flag.on = true
    const db = fakeDb(tables, (t, patch) => flag.on && t === 'messages' && 'pricing_subtype' in patch)
    const first = await replayPendingMessageStatuses(db, 'acc-1', 'wamid.1')
    expect(first.failures).toContain('message pricing')
    expect(tables.messages[0]).not.toHaveProperty('pricing_subtype')
    expect(tables.pending_message_statuses).toHaveLength(1)
    flag.on = false
    const second = await replayPendingMessageStatuses(db, 'acc-1', 'wamid.1')
    expect(second).toMatchObject({ advanced: [], pending: 1, failures: [] })
    expect(tables.messages[0]).toMatchObject({ status: 'read', pricing_subtype: 'free_tier' })
    expect(tables.pending_message_statuses).toHaveLength(0)
    expect(await replayPendingMessageStatuses(db, 'acc-1', 'wamid.1')).toEqual({ advanced: [], pending: 0, failures: [] })
  })

  it('status advanced but pricing failed: the status is reported once, the pricing is recovered on the retry, nothing is advanced twice', async () => {
    const tables = {
      messages: [message()],
      pending_message_statuses: [parked({ pricing_subtype: 'free_tier', pricing_type: 'free_customer_service' })],
    }
    flag.on = true
    const db = fakeDb(tables, (t, patch) => flag.on && t === 'messages' && 'pricing_subtype' in patch)
    const first = await replayPendingMessageStatuses(db, 'acc-1', 'wamid.1')
    expect(first.advanced).toHaveLength(1)
    expect(first.failures).toContain('message pricing')
    expect(tables.messages[0]).toMatchObject({ status: 'delivered' })
    expect(tables.messages[0]).not.toHaveProperty('pricing_subtype')
    expect(tables.pending_message_statuses).toHaveLength(1)
    flag.on = false
    const second = await replayPendingMessageStatuses(db, 'acc-1', 'wamid.1')
    expect(second).toMatchObject({ advanced: [], failures: [] })
    expect(tables.messages[0]).toMatchObject({ status: 'delivered', pricing_subtype: 'free_tier', pricing_type: 'free_customer_service' })
    expect(await replayPendingMessageStatuses(db, 'acc-1', 'wamid.1')).toEqual({ advanced: [], pending: 0, failures: [] })
  })

  it('a returned error while clearing applied statuses is reported; the repeat changes nothing', async () => {
    const tables = { messages: [message()], pending_message_statuses: [parked()] }
    flag.on = true
    const db = fakeDb(tables, undefined, (t, k) => flag.on && t === 'pending_message_statuses' && k === 'delete')
    const first = await replayPendingMessageStatuses(db, 'acc-1', 'wamid.1')
    expect(first.advanced).toHaveLength(1)
    expect(first.failures).toEqual(['clearing applied statuses'])
    flag.on = false
    const second = await replayPendingMessageStatuses(db, 'acc-1', 'wamid.1')
    expect(second).toMatchObject({ advanced: [], pending: 1, failures: [] })
    expect(tables.pending_message_statuses).toHaveLength(0)
  })

  it('never touches another account\'s message', async () => {
    const tables = { messages: [message({ account_id: 'acc-2' })], pending_message_statuses: [parked()] }
    const r = await replayPendingMessageStatuses(fakeDb(tables), 'acc-1', 'wamid.1')
    expect(r.failures).toEqual(['message not found'])
    expect(tables.messages[0].status).toBe('sent')
  })
})

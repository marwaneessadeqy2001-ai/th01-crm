import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  DEFAULT_BOT_PAUSE_MINUTES,
  MAX_BOT_PAUSE_MINUTES,
  applyHumanTakeover,
  computePauseUntil,
  laterOf,
  setConversationBotPause,
} from './human-takeover'

const NOW = new Date('2026-12-14T12:00:00.000Z')

describe('computePauseUntil', () => {
  it('adds the minutes, caps at the maximum, and 0/negative/NaN mean no pause', () => {
    expect(computePauseUntil(NOW, 30)).toBe('2026-12-14T12:30:00.000Z')
    expect(computePauseUntil(NOW, MAX_BOT_PAUSE_MINUTES * 10)).toBe(
      new Date(NOW.getTime() + MAX_BOT_PAUSE_MINUTES * 60_000).toISOString(),
    )
    expect(computePauseUntil(NOW, 0)).toBeNull()
    expect(computePauseUntil(NOW, -5)).toBeNull()
    expect(computePauseUntil(NOW, Number.NaN)).toBeNull()
  })
})

describe('laterOf', () => {
  it('never shortens an existing longer pause', () => {
    const a = '2026-12-15T00:00:00.000Z'
    const b = '2026-12-14T13:00:00.000Z'
    expect(laterOf(a, b)).toBe(a)
    expect(laterOf(b, a)).toBe(a)
    expect(laterOf(null, b)).toBe(b)
    expect(laterOf(a, null)).toBe(a)
    expect(laterOf(null, null)).toBeNull()
  })
})

/** Minimal chainable Supabase stand-in that records updates per table. */
function fakeDb(opts: { pauseMinutes?: number | null; existingPause?: string | null; matched?: boolean }) {
  const updates: { table: string; values: Record<string, unknown>; filters: [string, unknown][] }[] = []
  function builder(table: string) {
    let pending: { values: Record<string, unknown>; filters: [string, unknown][] } | null = null
    const b: Record<string, unknown> = {}
    b.select = vi.fn(() => b)
    b.eq = vi.fn((col: string, val: unknown) => {
      pending?.filters.push([col, val])
      return b
    })
    b.in = vi.fn((col: string, val: unknown) => {
      pending?.filters.push([col, val])
      return b
    })
    b.update = vi.fn((values: Record<string, unknown>) => {
      pending = { values, filters: [] }
      updates.push({ table, ...pending })
      return b
    })
    b.maybeSingle = vi.fn(async () => {
      if (table === 'whatsapp_config') {
        return { data: opts.pauseMinutes === null ? null : { bot_pause_minutes: opts.pauseMinutes ?? 60 }, error: null }
      }
      if (table === 'conversations') return { data: { bot_paused_until: opts.existingPause ?? null }, error: null }
      return { data: null, error: null }
    })
    b.then = (resolve: (v: unknown) => unknown) =>
      resolve({ data: opts.matched === false ? [] : [{ id: 'conv-1' }], error: null })
    return b
  }
  return { db: { from: vi.fn((t: string) => builder(t)) } as unknown as SupabaseClient, updates }
}

describe('applyHumanTakeover', () => {
  it('pauses bots for the configured minutes, records the source and yields active flow runs', async () => {
    const { db, updates } = fakeDb({ pauseMinutes: 60 })
    const r = await applyHumanTakeover({
      db,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'ct-1',
      source: 'business_app',
      now: NOW,
    })
    expect(r.pausedUntil).toBe('2026-12-14T13:00:00.000Z')
    const conv = updates.find((u) => u.table === 'conversations')!
    expect(conv.values).toEqual({
      bot_paused_until: '2026-12-14T13:00:00.000Z',
      last_human_reply_at: NOW.toISOString(),
      last_human_reply_source: 'business_app',
    })
    expect(conv.filters).toContainEqual(['account_id', 'acct-1'])
    const flows = updates.find((u) => u.table === 'flow_runs')!
    expect(flows.values).toMatchObject({ status: 'paused_by_agent', end_reason: 'agent_replied' })
    expect(flows.filters).toEqual(
      expect.arrayContaining([
        ['account_id', 'acct-1'],
        ['contact_id', 'ct-1'],
        ['status', 'active'],
      ]),
    )
      const pend = updates.find((u) => u.table === 'automation_pending_executions')!
    expect(pend.values).toEqual({ status: 'expired' })
    expect(pend.filters).toEqual(
      expect.arrayContaining([
        ['account_id', 'acct-1'],
        ['contact_id', 'ct-1'],
        ['status', ['pending', 'awaiting_reply']],
      ]),
    )
  })

  it('keeps a longer existing pause', async () => {
    const longer = '2026-12-20T00:00:00.000Z'
    const { db } = fakeDb({ pauseMinutes: 60, existingPause: longer })
    const r = await applyHumanTakeover({ db, accountId: 'a', conversationId: 'c', contactId: 'x', source: 'crm', now: NOW })
    expect(r.pausedUntil).toBe(longer)
  })

  it('0 minutes = record the human reply but do not pause or touch flow runs', async () => {
    const { db, updates } = fakeDb({ pauseMinutes: 0 })
    const r = await applyHumanTakeover({ db, accountId: 'a', conversationId: 'c', contactId: 'x', source: 'crm', now: NOW })
    expect(r.pausedUntil).toBeNull()
    expect(updates.map((u) => u.table)).toEqual(['conversations'])
  })

  it('falls back to the default when the account has no config row', async () => {
    const { db } = fakeDb({ pauseMinutes: null })
    const r = await applyHumanTakeover({ db, accountId: 'a', conversationId: 'c', contactId: 'x', source: 'crm', now: NOW })
    expect(r.pausedUntil).toBe(new Date(NOW.getTime() + DEFAULT_BOT_PAUSE_MINUTES * 60_000).toISOString())
  })

  it('never throws (a failed pause must not fail the human send)', async () => {
    const db = { from: () => { throw new Error('db down') } } as unknown as SupabaseClient
    await expect(
      applyHumanTakeover({ db, accountId: 'a', conversationId: 'c', contactId: 'x', source: 'crm', now: NOW }),
    ).resolves.toEqual({ pausedUntil: null })
  })
})

describe('setConversationBotPause', () => {
  it('pause uses the given minutes; resume clears it', async () => {
    const { db, updates } = fakeDb({})
    expect(
      await setConversationBotPause({ db, accountId: 'a', conversationId: 'c', action: 'pause', minutes: 15, now: NOW }),
    ).toEqual({ pausedUntil: '2026-12-14T12:15:00.000Z' })
    expect(
      await setConversationBotPause({ db, accountId: 'a', conversationId: 'c', action: 'resume', minutes: 15, now: NOW }),
    ).toEqual({ pausedUntil: null })
    expect(updates.map((u) => u.values.bot_paused_until)).toEqual(['2026-12-14T12:15:00.000Z', null])
  })

  it('returns null when the conversation is not in the account', async () => {
    const { db } = fakeDb({ matched: false })
    expect(
      await setConversationBotPause({ db, accountId: 'a', conversationId: 'other', action: 'resume', minutes: 1 }),
    ).toBeNull()
  })
})

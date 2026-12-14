import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  LOOP_MAX_AUTOMATED_SENDS,
  OutboundBlockedError,
  WINDOW_MS,
  decideOutbound,
  isKillSwitchOn,
  setOutboundPolicyStoreForTests,
  withOutboundContext,
  currentOutboundContext,
  type OutboundFacts,
  type OutboundPolicyStore,
} from './outbound-guard'
import { sendTemplateMessage, sendTextMessage } from './meta-api'

const NOW = Date.parse('2026-12-14T12:00:00.000Z')
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString()

function facts(over: Partial<OutboundFacts> = {}): OutboundFacts {
  return {
    killSwitch: false,
    outboundMode: 'live',
    conversation: { botPausedUntil: null, lastInboundAt: iso(60_000) },
    recentAutomatedSends: 0,
    now: NOW,
    ...over,
  }
}

describe('decideOutbound', () => {
  it('allows a human free-form reply inside the 24 h window', () => {
    expect(decideOutbound({ origin: 'human', messageType: 'text' }, facts())).toEqual({ allow: true })
  })

  it('kill switch beats everything, including templates and read receipts', () => {
    for (const messageType of ['text', 'template', 'status']) {
      expect(decideOutbound({ origin: 'human', messageType }, facts({ killSwitch: true }))).toEqual({
        allow: false,
        reason: 'kill_switch',
      })
    }
  })

  it('shadow mode blocks every origin and type', () => {
    for (const origin of ['human', 'api', 'automation', 'flow', 'ai', 'broadcast', 'system'] as const) {
      for (const messageType of ['text', 'template', 'interactive', 'status']) {
        expect(decideOutbound({ origin, messageType }, facts({ outboundMode: 'shadow' }))).toEqual({
          allow: false,
          reason: 'shadow_mode',
        })
      }
    }
  })

  it('bot pause blocks automated origins but never a human', () => {
    const paused = facts({ conversation: { botPausedUntil: iso(-60_000), lastInboundAt: iso(1000) } })
    for (const origin of ['automation', 'flow', 'ai'] as const) {
      expect(decideOutbound({ origin, messageType: 'text' }, paused)).toEqual({ allow: false, reason: 'bot_paused' })
      expect(decideOutbound({ origin, messageType: 'template' }, paused)).toEqual({ allow: false, reason: 'bot_paused' })
      expect(decideOutbound({ origin, messageType: 'status' }, paused)).toEqual({ allow: false, reason: 'bot_paused' })
    }
    expect(decideOutbound({ origin: 'human', messageType: 'text' }, paused)).toEqual({ allow: true })
    expect(decideOutbound({ origin: 'broadcast', messageType: 'template' }, paused)).toEqual({ allow: true })
  })

  it('an expired pause no longer blocks', () => {
    const expired = facts({ conversation: { botPausedUntil: iso(1), lastInboundAt: iso(1000) } })
    expect(decideOutbound({ origin: 'ai', messageType: 'text' }, expired)).toEqual({ allow: true })
  })

  it('24 h window: free-form needs a customer message in the last 24 h; templates are exempt', () => {
    const closed = facts({ conversation: { botPausedUntil: null, lastInboundAt: iso(WINDOW_MS + 1) } })
    expect(decideOutbound({ origin: 'human', messageType: 'text' }, closed)).toEqual({
      allow: false,
      reason: 'window_closed',
    })
    expect(decideOutbound({ origin: 'human', messageType: 'image' }, closed)).toMatchObject({ allow: false })
    expect(decideOutbound({ origin: 'automation', messageType: 'interactive' }, closed)).toMatchObject({
      allow: false,
    })
    expect(decideOutbound({ origin: 'human', messageType: 'template' }, closed)).toEqual({ allow: true })
    const justInside = facts({ conversation: { botPausedUntil: null, lastInboundAt: iso(WINDOW_MS - 1000) } })
    expect(decideOutbound({ origin: 'human', messageType: 'text' }, justInside)).toEqual({ allow: true })
  })

  it('unknown conversation or no inbound ever = window closed for free-form', () => {
    expect(decideOutbound({ origin: 'api', messageType: 'text' }, facts({ conversation: null }))).toEqual({
      allow: false,
      reason: 'window_closed',
    })
    expect(
      decideOutbound(
        { origin: 'api', messageType: 'text' },
        facts({ conversation: { botPausedUntil: null, lastInboundAt: null } }),
      ),
    ).toEqual({ allow: false, reason: 'window_closed' })
  })

  it('loop breaker caps automated sends per recipient, not human ones', () => {
    const busy = facts({ recentAutomatedSends: LOOP_MAX_AUTOMATED_SENDS })
    expect(decideOutbound({ origin: 'automation', messageType: 'text' }, busy)).toEqual({
      allow: false,
      reason: 'loop_breaker',
    })
    expect(decideOutbound({ origin: 'human', messageType: 'text' }, busy)).toEqual({ allow: true })
    expect(
      decideOutbound({ origin: 'flow', messageType: 'text' }, facts({ recentAutomatedSends: LOOP_MAX_AUTOMATED_SENDS - 1 })),
    ).toEqual({ allow: true })
  })
})

describe('isKillSwitchOn', () => {
  it('accepts on/1/true/yes, case-insensitive; anything else is off', () => {
    for (const v of ['on', 'ON', '1', 'true', 'Yes', ' on ']) {
      expect(isKillSwitchOn({ WHATSAPP_OUTBOUND_KILL_SWITCH: v } as unknown as NodeJS.ProcessEnv)).toBe(true)
    }
    for (const v of [undefined, '', 'off', '0', 'false', 'no']) {
      expect(isKillSwitchOn({ WHATSAPP_OUTBOUND_KILL_SWITCH: v } as unknown as NodeJS.ProcessEnv)).toBe(false)
    }
  })
})

describe('withOutboundContext', () => {
  it('outermost origin wins; an inner conversation id fills a gap', async () => {
    expect(currentOutboundContext()).toEqual({ origin: 'system', conversationId: null })
    await withOutboundContext({ origin: 'ai' }, () =>
      withOutboundContext({ origin: 'flow', conversationId: 'conv-1' }, async () => {
        expect(currentOutboundContext()).toEqual({ origin: 'ai', conversationId: 'conv-1' })
      }),
    )
  })
})

// ------------------------------------------------------------
// Enforcement through the real meta-api send path (fetch mocked).
// ------------------------------------------------------------

type Audit = {
  origin: string
  recipient: string | null
  messageType: string
  decision: 'pending' | 'sent' | 'failed' | 'blocked'
  reason: string | null
  preview: string | null
}

function fakeStore(over: {
  mode?: 'live' | 'shadow'
  config?: boolean
  pausedUntil?: string | null
  lastInboundAt?: string | null
  recent?: number
  failLoad?: boolean
}) {
  const audits: Audit[] = []
  const store: OutboundPolicyStore = {
    loadConfig: vi.fn(async () => {
      if (over.failLoad) throw new Error('db down')
      return over.config === false ? null : { accountId: 'acct-1', outboundMode: over.mode ?? 'live' }
    }),
    loadConversation: vi.fn(async () => ({
      id: 'conv-1',
      botPausedUntil: over.pausedUntil ?? null,
      lastInboundAt: over.lastInboundAt === undefined ? new Date().toISOString() : over.lastInboundAt,
    })),
    // Same semantics as outbound_reserve_send (migration 072): the count and
    // the insert happen together, before any await, so they are atomic here.
    reserveSend: vi.fn(async (row) => {
      if (row.loop) {
        const used =
          (over.recent ?? 0) +
          audits.filter(
            (a) =>
              a.recipient === row.recipient &&
              ['automation', 'flow', 'ai'].includes(a.origin) &&
              (a.decision === 'pending' || a.decision === 'sent'),
          ).length
        if (used >= row.loop.max) {
          audits.push({ ...row, decision: 'blocked', reason: 'loop_breaker' })
          return { auditId: audits.length - 1, allowed: false }
        }
      }
      audits.push({ ...row, decision: 'pending', reason: null })
      return { auditId: audits.length - 1, allowed: true }
    }),
    finalizeSend: vi.fn(async (id, outcome, reason) => {
      const a = audits[id as number]
      if (a.decision === 'pending') Object.assign(a, { decision: outcome, reason })
    }),
    recordAudit: vi.fn(async (row) => {
      audits.push(row as Audit)
    }),
  }
  return { store, audits }
}

describe('enforceOutboundPolicy via sendTextMessage', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  beforeEach(() => {
    fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ messages: [{ id: 'wamid.OUT' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    setOutboundPolicyStoreForTests(undefined)
  })

  const send = () => sendTextMessage({ phoneNumberId: 'PN', accessToken: 'tok', to: '15550001111', text: 'hi' })

  it('kill switch: no HTTP call, no DB call', async () => {
    vi.stubEnv('WHATSAPP_OUTBOUND_KILL_SWITCH', 'on')
    const { store } = fakeStore({})
    setOutboundPolicyStoreForTests(store)
    await expect(send()).rejects.toMatchObject({ name: 'OutboundBlockedError', reason: 'kill_switch' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(store.loadConfig).not.toHaveBeenCalled()
  })

  it('shadow mode: blocked before Meta and audited', async () => {
    const { store, audits } = fakeStore({ mode: 'shadow' })
    setOutboundPolicyStoreForTests(store)
    await expect(withOutboundContext({ origin: 'human', conversationId: 'conv-1' }, send)).rejects.toBeInstanceOf(
      OutboundBlockedError,
    )
    expect(fetchMock).not.toHaveBeenCalled()
    expect(audits).toEqual([
      expect.objectContaining({ decision: 'blocked', reason: 'shadow_mode', origin: 'human', preview: 'hi' }),
    ])
  })

  it('fails closed when the policy cannot be loaded', async () => {
    setOutboundPolicyStoreForTests(fakeStore({ failLoad: true }).store)
    await expect(send()).rejects.toMatchObject({ reason: 'policy_unavailable' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('fails closed when the phone number has no (unique) config', async () => {
    setOutboundPolicyStoreForTests(fakeStore({ config: false }).store)
    await expect(send()).rejects.toMatchObject({ reason: 'policy_unavailable' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('bot pause blocks an automation send but lets the human through', async () => {
    const { store, audits } = fakeStore({ pausedUntil: new Date(Date.now() + 3_600_000).toISOString() })
    setOutboundPolicyStoreForTests(store)
    await expect(withOutboundContext({ origin: 'automation' }, send)).rejects.toMatchObject({ reason: 'bot_paused' })
    expect(fetchMock).not.toHaveBeenCalled()
    await withOutboundContext({ origin: 'human' }, send)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(audits.map((a) => [a.origin, a.decision])).toEqual([
      ['automation', 'blocked'],
      ['human', 'sent'],
    ])
  })

  it('window closed blocks free-form but not a template', async () => {
    const { store } = fakeStore({ lastInboundAt: new Date(Date.now() - WINDOW_MS - 60_000).toISOString() })
    setOutboundPolicyStoreForTests(store)
    await expect(send()).rejects.toMatchObject({ reason: 'window_closed' })
    expect(fetchMock).not.toHaveBeenCalled()
    await sendTemplateMessage({
      phoneNumberId: 'PN',
      accessToken: 'tok',
      to: '15550001111',
      accountId: 'acct-1',
      templateName: 'hello_world',
      language: 'en_US',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('loop breaker stops a runaway automation', async () => {
    const { store } = fakeStore({ recent: LOOP_MAX_AUTOMATED_SENDS })
    setOutboundPolicyStoreForTests(store)
    await expect(withOutboundContext({ origin: 'flow' }, send)).rejects.toMatchObject({ reason: 'loop_breaker' })
    expect(store.reserveSend).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acct-1',
        recipient: '15550001111',
        loop: { windowSeconds: 60, max: LOOP_MAX_AUTOMATED_SENDS },
      }),
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('concurrent automated sends cannot slip past the loop breaker', async () => {
    const { store, audits } = fakeStore({})
    setOutboundPolicyStoreForTests(store)
    const outcomes = await Promise.allSettled(
      Array.from({ length: 25 }, () => withOutboundContext({ origin: 'automation' }, send)),
    )
    const sent = outcomes.filter((o) => o.status === 'fulfilled').length
    const looped = outcomes.filter(
      (o) => o.status === 'rejected' && (o.reason as { reason?: string }).reason === 'loop_breaker',
    ).length
    expect(sent).toBe(LOOP_MAX_AUTOMATED_SENDS)
    expect(looped).toBe(25 - LOOP_MAX_AUTOMATED_SENDS)
    expect(fetchMock).toHaveBeenCalledTimes(LOOP_MAX_AUTOMATED_SENDS)
    expect(audits.filter((a) => a.decision === 'sent')).toHaveLength(LOOP_MAX_AUTOMATED_SENDS)
    expect(audits.filter((a) => a.decision === 'pending')).toHaveLength(0)
  })

  it('human sends are never loop-limited and reserve without a loop check', async () => {
    const { store } = fakeStore({ recent: 99 })
    setOutboundPolicyStoreForTests(store)
    await withOutboundContext({ origin: 'human' }, send)
    expect(store.reserveSend).toHaveBeenCalledWith(expect.objectContaining({ loop: null }))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('fails closed when the reservation cannot be written', async () => {
    const { store } = fakeStore({})
    store.reserveSend = vi.fn(async () => {
      throw new Error('rpc missing')
    })
    setOutboundPolicyStoreForTests(store)
    await expect(send()).rejects.toMatchObject({ reason: 'policy_unavailable' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('marks the reservation failed when Meta refuses, sent when it accepts', async () => {
    const { store, audits } = fakeStore({})
    setOutboundPolicyStoreForTests(store)
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: 'boom' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      }),
    )
    await expect(send()).rejects.toThrow()
    expect(audits).toEqual([expect.objectContaining({ decision: 'failed', reason: expect.stringContaining('boom') })])
    await send()
    expect(audits[1]).toEqual(expect.objectContaining({ decision: 'sent', origin: 'system', messageType: 'text' }))

    fetchMock.mockRejectedValueOnce(new Error('socket hang up'))
    await expect(send()).rejects.toThrow('socket hang up')
    expect(audits[2]).toEqual(expect.objectContaining({ decision: 'failed', reason: 'socket hang up' }))
  })
})

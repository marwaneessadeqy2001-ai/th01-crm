import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * Outbound safety gate for every call to Meta's `/messages` endpoint.
 *
 * `meta-api.ts` calls {@link enforceOutboundPolicy} immediately before the
 * HTTP POST, so no code path (inbox, automations, flows, AI, broadcasts,
 * public API, typing indicators, read receipts, reactions) can reach Meta
 * without passing through it. Checks, in order:
 *
 *   1. Global kill switch   — env WHATSAPP_OUTBOUND_KILL_SWITCH=on. No DB.
 *   2. Shadow mode          — whatsapp_config.outbound_mode='shadow'.
 *   3. Bot pause            — automated origins only, while the
 *                             conversation is under human takeover.
 *   4. 24-hour window       — free-form (non-template) messages need a
 *                             customer message in the last 24 h.
 *   5. Loop breaker         — too many automated sends to one recipient
 *                             in a short time.
 *
 * Fails CLOSED: if the policy facts cannot be loaded, the send is blocked.
 */

export type OutboundOrigin =
  | 'human' // agent in the CRM inbox
  | 'api' // public v1 API (API key)
  | 'automation'
  | 'flow'
  | 'ai'
  | 'broadcast'
  | 'system' // anything not tagged (fallback)

export const AUTOMATED_ORIGINS: ReadonlySet<OutboundOrigin> = new Set([
  'automation',
  'flow',
  'ai',
])

export type OutboundBlockReason =
  | 'kill_switch'
  | 'shadow_mode'
  | 'bot_paused'
  | 'window_closed'
  | 'loop_breaker'
  | 'policy_unavailable'

export class OutboundBlockedError extends Error {
  readonly reason: OutboundBlockReason
  constructor(reason: OutboundBlockReason, detail?: string) {
    super(`Outbound WhatsApp message blocked (${reason})${detail ? `: ${detail}` : ''}`)
    this.name = 'OutboundBlockedError'
    this.reason = reason
  }
}

export function isOutboundBlockedError(err: unknown): err is OutboundBlockedError {
  return err instanceof OutboundBlockedError
}

// ------------------------------------------------------------
// Origin context (who is sending, for which conversation)
// ------------------------------------------------------------

export interface OutboundContext {
  origin: OutboundOrigin
  conversationId?: string | null
}

const contextStore = new AsyncLocalStorage<OutboundContext>()

/**
 * Run `fn` with an outbound origin attached. The OUTERMOST context wins:
 * the AI auto-reply tags its send 'ai' and the shared engine helper it
 * calls (which would tag 'flow') cannot downgrade it. A conversation id
 * is filled in from an inner context when the outer one lacks it.
 */
export function withOutboundContext<T>(ctx: OutboundContext, fn: () => T): T {
  const outer = contextStore.getStore()
  const merged: OutboundContext = outer
    ? { origin: outer.origin, conversationId: outer.conversationId ?? ctx.conversationId ?? null }
    : ctx
  return contextStore.run(merged, fn)
}

export function currentOutboundContext(): OutboundContext {
  return contextStore.getStore() ?? { origin: 'system', conversationId: null }
}

// ------------------------------------------------------------
// Pure decision
// ------------------------------------------------------------

export const WINDOW_MS = 24 * 60 * 60 * 1000
export const LOOP_WINDOW_MS = 60 * 1000
export const LOOP_MAX_AUTOMATED_SENDS = 10

export interface OutboundRequest {
  origin: OutboundOrigin
  /** Meta message type (text, template, interactive, image, …) or 'status' for read receipts / typing. */
  messageType: string
}

export interface OutboundFacts {
  killSwitch: boolean
  outboundMode: 'live' | 'shadow'
  /** Conversation the send belongs to, if known. */
  conversation: { botPausedUntil: string | null; lastInboundAt: string | null } | null
  /** Automated sends to this recipient within LOOP_WINDOW_MS. */
  recentAutomatedSends: number
  now: number
}

export type OutboundDecision = { allow: true } | { allow: false; reason: OutboundBlockReason }

export function isWindowExempt(messageType: string): boolean {
  // Templates are allowed outside the window (that is what they exist for).
  // Read receipts / typing indicators only follow an inbound message.
  return messageType === 'template' || messageType === 'status'
}

export function isBotPaused(botPausedUntil: string | null | undefined, now: number): boolean {
  if (!botPausedUntil) return false
  const until = Date.parse(botPausedUntil)
  return Number.isFinite(until) && until > now
}

export function isWithinServiceWindow(lastInboundAt: string | null | undefined, now: number): boolean {
  if (!lastInboundAt) return false
  const at = Date.parse(lastInboundAt)
  return Number.isFinite(at) && now - at < WINDOW_MS
}

export function decideOutbound(req: OutboundRequest, facts: OutboundFacts): OutboundDecision {
  if (facts.killSwitch) return { allow: false, reason: 'kill_switch' }
  if (facts.outboundMode === 'shadow') return { allow: false, reason: 'shadow_mode' }

  const automated = AUTOMATED_ORIGINS.has(req.origin)
  if (req.messageType === 'status') {
    // Typing / read receipt: never an automated-loop risk, never window-bound,
    // but must stay silent while a human owns the conversation.
    if (automated && isBotPaused(facts.conversation?.botPausedUntil, facts.now)) {
      return { allow: false, reason: 'bot_paused' }
    }
    return { allow: true }
  }

  if (automated && isBotPaused(facts.conversation?.botPausedUntil, facts.now)) {
    return { allow: false, reason: 'bot_paused' }
  }
  if (!isWindowExempt(req.messageType) && !isWithinServiceWindow(facts.conversation?.lastInboundAt, facts.now)) {
    return { allow: false, reason: 'window_closed' }
  }
  if (automated && facts.recentAutomatedSends >= LOOP_MAX_AUTOMATED_SENDS) {
    return { allow: false, reason: 'loop_breaker' }
  }
  return { allow: true }
}

export function isKillSwitchOn(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.WHATSAPP_OUTBOUND_KILL_SWITCH ?? '').trim().toLowerCase()
  return v === 'on' || v === '1' || v === 'true' || v === 'yes'
}

// ------------------------------------------------------------
// Facts store (DB). Injectable for tests.
// ------------------------------------------------------------

export interface OutboundPolicyStore {
  loadConfig(phoneNumberId: string): Promise<{ accountId: string; outboundMode: 'live' | 'shadow' } | null>
  loadConversation(args: {
    accountId: string
    conversationId: string | null
    recipient: string
  }): Promise<{ id: string; botPausedUntil: string | null; lastInboundAt: string | null } | null>
  countRecentAutomatedSends(args: { accountId: string; recipient: string; sinceIso: string }): Promise<number>
  recordAudit(row: {
    accountId: string
    phoneNumberId: string
    recipient: string | null
    conversationId: string | null
    origin: OutboundOrigin
    messageType: string
    decision: 'sent' | 'blocked'
    reason: string | null
    preview: string | null
  }): Promise<void>
}

let storeOverride: OutboundPolicyStore | null | undefined

/** Tests: inject a fake store; pass `undefined` to restore the default. */
export function setOutboundPolicyStoreForTests(store: OutboundPolicyStore | null | undefined): void {
  storeOverride = store
}

async function resolveStore(): Promise<OutboundPolicyStore | null> {
  if (storeOverride !== undefined) return storeOverride
  // Unit tests run without Supabase credentials: DB-backed checks are
  // skipped there (the kill switch still applies). Every real runtime
  // (dev, VPS) has both variables, so the full policy is enforced.
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return null
  const mod = await import('./outbound-policy-store')
  return mod.supabaseOutboundPolicyStore()
}

// ------------------------------------------------------------
// Enforcement entry points (called from meta-api.ts)
// ------------------------------------------------------------

export interface OutboundEnvelope {
  phoneNumberId: string
  body: Record<string, unknown>
}

function envelopeType(body: Record<string, unknown>): string {
  if (typeof body.status === 'string') return 'status'
  return typeof body.type === 'string' ? body.type : 'unknown'
}

function envelopeRecipient(body: Record<string, unknown>): string | null {
  const r = (body.to ?? body.recipient) as unknown
  return typeof r === 'string' ? r : null
}

function envelopePreview(body: Record<string, unknown>): string | null {
  const type = envelopeType(body)
  const part = body[type] as Record<string, unknown> | undefined
  let text: unknown = null
  if (type === 'text') text = (part as { body?: string } | undefined)?.body
  else if (type === 'template') text = `[template] ${(part as { name?: string } | undefined)?.name ?? ''}`
  else if (type === 'interactive') text = (part as { body?: { text?: string } } | undefined)?.body?.text
  else if (part && typeof part === 'object') text = (part as { caption?: string }).caption ?? `[${type}]`
  return typeof text === 'string' ? text.slice(0, 280) : null
}

export interface EnforcedSend {
  /** Call after Meta accepted the message (records the audit row). */
  recordSent(): Promise<void>
}

const NOOP_SEND: EnforcedSend = { recordSent: async () => {} }

/**
 * Throws {@link OutboundBlockedError} when the send must not reach Meta.
 * On allow, returns a handle whose `recordSent()` logs the delivery.
 */
export async function enforceOutboundPolicy(envelope: OutboundEnvelope): Promise<EnforcedSend> {
  const { phoneNumberId, body } = envelope
  const ctx = currentOutboundContext()
  const messageType = envelopeType(body)

  if (isKillSwitchOn()) {
    console.warn(`[outbound-guard] BLOCKED kill_switch origin=${ctx.origin} type=${messageType}`)
    throw new OutboundBlockedError('kill_switch')
  }

  const store = await resolveStore()
  if (!store) return NOOP_SEND

  const recipient = envelopeRecipient(body)
  const now = Date.now()

  let config: Awaited<ReturnType<OutboundPolicyStore['loadConfig']>>
  let conversation: Awaited<ReturnType<OutboundPolicyStore['loadConversation']>> = null
  let recent = 0
  try {
    config = await store.loadConfig(phoneNumberId)
    if (!config) throw new Error('no whatsapp_config for phone number')
    if (messageType !== 'status' || AUTOMATED_ORIGINS.has(ctx.origin)) {
      conversation = await store.loadConversation({
        accountId: config.accountId,
        conversationId: ctx.conversationId ?? null,
        recipient: recipient ?? '',
      })
    }
    if (AUTOMATED_ORIGINS.has(ctx.origin) && recipient && messageType !== 'status') {
      recent = await store.countRecentAutomatedSends({
        accountId: config.accountId,
        recipient,
        sinceIso: new Date(now - LOOP_WINDOW_MS).toISOString(),
      })
    }
  } catch (err) {
    console.error('[outbound-guard] BLOCKED policy_unavailable:', err instanceof Error ? err.message : err)
    throw new OutboundBlockedError('policy_unavailable')
  }

  const decision = decideOutbound(
    { origin: ctx.origin, messageType },
    {
      killSwitch: false,
      outboundMode: config.outboundMode,
      conversation: conversation
        ? { botPausedUntil: conversation.botPausedUntil, lastInboundAt: conversation.lastInboundAt }
        : null,
      recentAutomatedSends: recent,
      now,
    },
  )

  const audit = (decision: 'sent' | 'blocked', reason: string | null) =>
    store
      .recordAudit({
        accountId: config!.accountId,
        phoneNumberId,
        recipient,
        conversationId: conversation?.id ?? ctx.conversationId ?? null,
        origin: ctx.origin,
        messageType,
        decision,
        reason,
        preview: envelopePreview(body),
      })
      .catch((err) => console.error('[outbound-guard] audit insert failed:', err instanceof Error ? err.message : err))

  if (!decision.allow) {
    // Typing indicators / read receipts are not worth an audit row each.
    if (messageType !== 'status') await audit('blocked', decision.reason)
    console.warn(`[outbound-guard] BLOCKED ${decision.reason} origin=${ctx.origin} type=${messageType}`)
    throw new OutboundBlockedError(decision.reason)
  }

  if (messageType === 'status') return NOOP_SEND
  return { recordSent: () => audit('sent', null) }
}

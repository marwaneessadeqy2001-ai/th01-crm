import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Human takeover: when a person replies (from the CRM inbox or from the
 * WhatsApp Business app on the phone), automated senders — flows,
 * automations, AI — stay silent for that conversation until
 * `bot_paused_until`. The outbound guard enforces it at send time, and the
 * webhook skips bot dispatch for inbound messages while it is in force.
 */

export type HumanReplySource = 'crm' | 'business_app'

export const DEFAULT_BOT_PAUSE_MINUTES = 720
export const MAX_BOT_PAUSE_MINUTES = 43200

export function computePauseUntil(now: Date, minutes: number): string | null {
  if (!Number.isFinite(minutes) || minutes <= 0) return null
  const capped = Math.min(Math.floor(minutes), MAX_BOT_PAUSE_MINUTES)
  return new Date(now.getTime() + capped * 60_000).toISOString()
}

/** Never shorten an existing, longer pause. */
export function laterOf(a: string | null | undefined, b: string | null): string | null {
  if (!a) return b
  if (!b) return a
  return Date.parse(a) >= Date.parse(b) ? a : b
}

export async function loadBotPauseMinutes(db: SupabaseClient, accountId: string): Promise<number> {
  const { data } = await db
    .from('whatsapp_config')
    .select('bot_pause_minutes')
    .eq('account_id', accountId)
    .maybeSingle()
  const v = data?.bot_pause_minutes
  return typeof v === 'number' ? v : DEFAULT_BOT_PAUSE_MINUTES
}

/**
 * Record a human reply and pause bots for the account's configured time.
 * Also stops any active flow run for the contact. Best-effort: logs and
 * returns on failure (a missed pause must not fail the human's send).
 */
export async function applyHumanTakeover(args: {
  db: SupabaseClient // service-role client
  accountId: string
  conversationId: string
  contactId: string
  source: HumanReplySource
  now?: Date
}): Promise<{ pausedUntil: string | null }> {
  const { db, accountId, conversationId, contactId, source } = args
  const now = args.now ?? new Date()
  try {
    const minutes = await loadBotPauseMinutes(db, accountId)
    const { data: conv } = await db
      .from('conversations')
      .select('bot_paused_until')
      .eq('id', conversationId)
      .eq('account_id', accountId)
      .maybeSingle()
    const pausedUntil = laterOf(conv?.bot_paused_until ?? null, computePauseUntil(now, minutes))

    const { error } = await db
      .from('conversations')
      .update({
        bot_paused_until: pausedUntil,
        last_human_reply_at: now.toISOString(),
        last_human_reply_source: source,
      })
      .eq('id', conversationId)
      .eq('account_id', accountId)
    if (error) console.error('[takeover] conversation update failed:', error.message)

    if (pausedUntil) {
      const { error: flowErr } = await db
        .from('flow_runs')
        .update({ status: 'paused_by_agent', ended_at: now.toISOString(), end_reason: 'agent_replied' })
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .eq('status', 'active')
      if (flowErr) console.error('[takeover] flow pause failed:', flowErr.message)

      // Cancel delayed / waiting automation steps for this contact so no
      // scheduled automated reply fires after the human took over.
      const { error: pendErr } = await db
        .from('automation_pending_executions')
        .update({ status: 'expired' })
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .in('status', ['pending', 'awaiting_reply'])
      if (pendErr) console.error('[takeover] pending automation cancel failed:', pendErr.message)
    }
    return { pausedUntil }
  } catch (err) {
    console.error('[takeover] failed:', err instanceof Error ? err.message : err)
    return { pausedUntil: null }
  }
}

/** Manually pause (for the configured time) or resume bots on a conversation. */
export async function setConversationBotPause(args: {
  db: SupabaseClient
  accountId: string
  conversationId: string
  action: 'pause' | 'resume'
  minutes?: number
  now?: Date
}): Promise<{ pausedUntil: string | null } | null> {
  const { db, accountId, conversationId, action } = args
  const now = args.now ?? new Date()
  const minutes = args.minutes ?? (await loadBotPauseMinutes(db, accountId))
  const pausedUntil = action === 'resume' ? null : computePauseUntil(now, minutes || DEFAULT_BOT_PAUSE_MINUTES)
  const { data, error } = await db
    .from('conversations')
    .update({ bot_paused_until: pausedUntil })
    .eq('id', conversationId)
    .eq('account_id', accountId)
    .select('id')
  if (error) throw new Error(error.message)
  if (!data || data.length === 0) return null
  return { pausedUntil }
}

import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { isKillSwitchOn, parseRecipientAllowlist } from '@/lib/whatsapp/outbound-guard'

/** Allowlist status for the UI: never exposes the numbers themselves. */
function recipientAllowlistStatus(): { state: 'off' | 'active' | 'invalid'; count: number } {
  const list = parseRecipientAllowlist()
  if (!list) return { state: 'off', count: 0 }
  if (list === 'invalid') return { state: 'invalid', count: 0 }
  return { state: 'active', count: list.size }
}
import { MAX_BOT_PAUSE_MINUTES } from '@/lib/whatsapp/human-takeover'

const t = getT('Api')

/**
 * Messaging safety settings for the account's WhatsApp number.
 *
 * GET   (agent+)  { configured, outbound_mode, is_coexistence, bot_pause_minutes, kill_switch }
 * PATCH (admin+)  { outbound_mode?: 'live' | 'shadow', bot_pause_minutes?: 0..43200 }
 *
 * The global kill switch is server-only (env WHATSAPP_OUTBOUND_KILL_SWITCH)
 * and is reported read-only. whatsapp_config is server-write-only, so the
 * PATCH goes through the service role, scoped to the caller's account.
 */
export async function GET() {
  try {
    const { accountId } = await requireRole('agent')
    const { data, error } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('outbound_mode, is_coexistence, bot_pause_minutes')
      .eq('account_id', accountId)
      .maybeSingle()
    if (error) {
      console.error('[safety] load error:', error.message)
      return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 })
    }
    return NextResponse.json({
      configured: data != null,
      outbound_mode: data?.outbound_mode ?? 'live',
      is_coexistence: data?.is_coexistence === true,
      bot_pause_minutes: data?.bot_pause_minutes ?? 720,
      kill_switch: isKillSwitchOn(),
      recipient_allowlist: recipientAllowlistStatus(),
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function PATCH(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin')
    const limit = checkRateLimit(`wa-safety:${userId}`, RATE_LIMITS.send)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: t('safety.invalidBody') }, { status: 400 })
    }
    const update: Record<string, unknown> = {}
    if (body.outbound_mode !== undefined) {
      if (body.outbound_mode !== 'live' && body.outbound_mode !== 'shadow') {
        return NextResponse.json({ error: t('safety.invalidMode') }, { status: 400 })
      }
      update.outbound_mode = body.outbound_mode
    }
    if (body.bot_pause_minutes !== undefined) {
      const m = Number(body.bot_pause_minutes)
      if (!Number.isInteger(m) || m < 0 || m > MAX_BOT_PAUSE_MINUTES) {
        return NextResponse.json({ error: t('safety.invalidPauseMinutes') }, { status: 400 })
      }
      update.bot_pause_minutes = m
    }
    if (Object.keys(update).length === 0) {
      return NextResponse.json({ error: t('safety.invalidBody') }, { status: 400 })
    }
    update.updated_at = new Date().toISOString()

    const { data, error } = await supabaseAdmin()
      .from('whatsapp_config')
      .update(update)
      .eq('account_id', accountId)
      .select('outbound_mode, is_coexistence, bot_pause_minutes')
    if (error) {
      console.error('[safety] update error:', error.message)
      return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 })
    }
    if (!data || data.length === 0) {
      return NextResponse.json({ error: t('safety.notConfigured') }, { status: 404 })
    }
    console.info(`[safety] account ${accountId} updated by ${userId}:`, JSON.stringify(update))
    return NextResponse.json({ success: true, ...data[0], kill_switch: isKillSwitchOn(), recipient_allowlist: recipientAllowlistStatus() })
  } catch (err) {
    return toErrorResponse(err)
  }
}

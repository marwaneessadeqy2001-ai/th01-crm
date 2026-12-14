import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { MAX_BOT_PAUSE_MINUTES, setConversationBotPause } from '@/lib/whatsapp/human-takeover'

const t = getT('Api')

type Params = { params: Promise<{ id: string }> }

/**
 * POST /api/conversations/[id]/bot-pause  (agent+)
 *
 * Human takeover from the inbox. Body: { action: 'pause' | 'resume', minutes?: number }
 *   - pause:  flows, automations and AI stay silent on this conversation
 *             for `minutes` (default: the account's bot_pause_minutes).
 *   - resume: clear the pause now.
 *
 * The conversation is looked up through the caller's RLS-scoped session
 * first, so a conversation outside the caller's account is a 404; the write
 * goes through the service role (bot_paused_until is server-owned).
 */
export async function POST(request: Request, { params }: Params) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')
    const limit = checkRateLimit(`bot-pause:${userId}`, RATE_LIMITS.send)
    if (!limit.success) return rateLimitResponse(limit)

    const { id } = await params
    const body = await request.json().catch(() => null)
    const action = body?.action
    if (action !== 'pause' && action !== 'resume') {
      return NextResponse.json({ error: t('botPause.invalidAction') }, { status: 400 })
    }
    let minutes: number | undefined
    if (action === 'pause' && body.minutes !== undefined) {
      const m = Number(body.minutes)
      if (!Number.isInteger(m) || m < 1 || m > MAX_BOT_PAUSE_MINUTES) {
        return NextResponse.json({ error: t('botPause.invalidMinutes') }, { status: 400 })
      }
      minutes = m
    }

    const { data: conv, error: convErr } = await supabase
      .from('conversations')
      .select('id')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle()
    if (convErr) {
      console.error('[bot-pause] conversation lookup error:', convErr)
      return NextResponse.json({ error: t('common.failedToLoadConversation') }, { status: 500 })
    }
    if (!conv) {
      return NextResponse.json({ error: t('common.conversationNotFound') }, { status: 404 })
    }

    const result = await setConversationBotPause({
      db: supabaseAdmin(),
      accountId,
      conversationId: id,
      action,
      minutes,
    })
    if (!result) {
      return NextResponse.json({ error: t('common.conversationNotFound') }, { status: 404 })
    }
    return NextResponse.json({ success: true, bot_paused_until: result.pausedUntil })
  } catch (err) {
    return toErrorResponse(err)
  }
}

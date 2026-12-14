/**
 * Upload the documents of active flows to Meta ahead of time, so that no
 * customer waits for a first upload. Sends no message. Called from the flows
 * cron (which also re-warms after a restart or an expiry) and on activation.
 */

import { supabaseAdmin } from '@/lib/flows/admin-client'
import { parseMediaUrl } from '@/lib/storage/media-ref'
import { decrypt } from './encryption'
import { uploadMetaMedia } from './meta-api'
import { resolveMetaMediaId } from './meta-media-cache'
import { isKillSwitchOn, parseRecipientAllowlist } from './outbound-guard'

export async function prewarmFlowMedia(only: { flowId?: string } = {}): Promise<number> {
  // Nothing may leave while sending is switched off.
  if (isKillSwitchOn()) return 0
  let warmed = 0
  try {
    const db = supabaseAdmin()
    let query = db.from('flows').select('id, account_id').eq('status', 'active')
    if (only.flowId) query = query.eq('id', only.flowId)
    const { data: flows } = await query
    if (!flows?.length) return 0

    const { data: nodes } = await db
      .from('flow_nodes')
      .select('flow_id, config')
      .eq('node_type', 'send_media')
      .in('flow_id', flows.map((f) => f.id))

    for (const node of nodes ?? []) {
      const config = node.config as { media_type?: string; media_url?: string; filename?: string }
      const ref = config.media_type === 'document' && config.media_url ? parseMediaUrl(config.media_url) : null
      if (!ref) continue
      const accountId = flows.find((f) => f.id === node.flow_id)!.account_id
      try {
        const { data: wa } = await db
          .from('whatsapp_config')
          .select('phone_number_id, access_token, outbound_mode')
          .eq('account_id', accountId)
          .single()
        // A receive-only number (shadow, no test lane) will not send it.
        if (!wa || (wa.outbound_mode === 'shadow' && !parseRecipientAllowlist())) continue
        await resolveMetaMediaId({
          ref,
          phoneNumberId: wa.phone_number_id,
          accountId,
          upload: (file) =>
            uploadMetaMedia({
              phoneNumberId: wa.phone_number_id,
              accessToken: decrypt(wa.access_token),
              file,
              filename: config.filename || ref.path.split('/').pop()!,
            }),
        })
        warmed += 1
      } catch (err) {
        console.warn('[media-prewarm] failed:', err instanceof Error ? err.message : err)
      }
    }
  } catch (err) {
    console.warn('[media-prewarm] failed:', err instanceof Error ? err.message : err)
  }
  return warmed
}

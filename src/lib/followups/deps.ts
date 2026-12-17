import type { SupabaseClient } from '@supabase/supabase-js'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { decrypt } from '@/lib/whatsapp/encryption'
import { persistBotMessage, resolveEngineRecipient, sendWithPhoneVariants } from '@/lib/whatsapp/engine-send'
import { sendTextMessage } from '@/lib/whatsapp/meta-api'
import { replayPendingMessageStatuses } from '@/lib/whatsapp/message-status-sync'
import { firstName } from './core'
import type { PreparedSend, RunnerDeps } from './runner'

/** Production wiring of the runner: service-role client, the existing text sender and guard. */
export function productionDeps(db: SupabaseClient = supabaseAdmin()): RunnerDeps {
  return {
    db,

    async loadRenderValues(job) {
      const [{ data: deal }, { data: contact }] = await Promise.all([
        db.from('deals').select('product:products(name)').eq('id', job.deal_id).eq('account_id', job.account_id).maybeSingle(),
        db.from('contacts').select('name').eq('id', job.contact_id).eq('account_id', job.account_id).maybeSingle(),
      ])
      const product = (deal as { product?: { name?: string } | { name?: string }[] | null } | null)?.product
      const productName = Array.isArray(product) ? product[0]?.name : product?.name
      return {
        'product.name': productName ?? null,
        'contact.name': (contact?.name as string | null) ?? null,
        'contact.first_name': firstName(contact?.name as string | null),
      }
    },

    // Mirrors the automation engine's text send, split so nothing is sent before begin_send.
    async prepareSend(job, text): Promise<PreparedSend> {
      const recipient = await resolveEngineRecipient(db, {
        accountId: job.account_id, conversationId: job.conversation_id, contactId: job.contact_id,
      })
      const { data: config, error } = await db.from('whatsapp_config').select('*')
        .eq('account_id', job.account_id).single()
      if (error || !config) throw new Error('WhatsApp is not configured for this account')
      const accessToken = decrypt(config.access_token)
      return {
        execute: () => sendWithPhoneVariants(db, recipient, async (phone) =>
          (await sendTextMessage({ phoneNumberId: config.phone_number_id, accessToken, to: phone, text })).messageId),
        // Idempotent: a retry after a lost reply must not create a second row.
        persist: async (wamid) => {
          const { data: existing } = await db.from('messages').select('id')
            .eq('conversation_id', job.conversation_id).eq('message_id', wamid).limit(1)
          if (existing?.length) return
          await persistBotMessage(db, {
            accountId: job.account_id,
            conversationId: job.conversation_id,
            row: { content_type: 'text', content_text: text, message_id: wamid, status: 'sent' },
            lastMessageText: text,
          })
        },
        // Same replay the manual send path does: a delivered/read/failed webhook that beat the row.
        // Throws when the replay was incomplete (database error, status not applied) so the
        // runner retries it; "nothing parked" is a success. A repeat cannot duplicate anything.
        replay: async (wamid) => {
          const r = await replayPendingMessageStatuses(db, job.account_id, wamid)
          if (r.failures.length) throw new Error(`replay incomplete: ${r.failures.join(', ')}`)
        },
      }
    },
  }
}

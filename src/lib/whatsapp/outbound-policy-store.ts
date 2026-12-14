import { createClient, type SupabaseClient } from '@supabase/supabase-js'

import { AUTOMATED_ORIGINS, type OutboundPolicyStore } from './outbound-guard'

let client: SupabaseClient | null = null

function admin(): SupabaseClient {
  if (!client) {
    client = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
  }
  return client
}

/** Digits only, for matching a Meta recipient against stored contact phones. */
function digits(v: string): string {
  return v.replace(/\D/g, '')
}

export function supabaseOutboundPolicyStore(): OutboundPolicyStore {
  return {
    async loadConfig(phoneNumberId) {
      const { data, error } = await admin()
        .from('whatsapp_config')
        .select('account_id, outbound_mode')
        .eq('phone_number_id', phoneNumberId)
      if (error) throw new Error(error.message)
      if (!data || data.length !== 1) return null
      return {
        accountId: data[0].account_id as string,
        outboundMode: data[0].outbound_mode === 'shadow' ? 'shadow' : 'live',
      }
    },

    async loadConversation({ accountId, conversationId, recipient }) {
      const db = admin()
      if (conversationId) {
        const { data, error } = await db
          .from('conversations')
          .select('id, bot_paused_until, last_inbound_at')
          .eq('id', conversationId)
          .eq('account_id', accountId)
          .maybeSingle()
        if (error) throw new Error(error.message)
        if (data) {
          return { id: data.id, botPausedUntil: data.bot_paused_until, lastInboundAt: data.last_inbound_at }
        }
      }
      if (!recipient) return null

      // Resolve the contact by phone (digits) or business-scoped user id.
      const isBsuid = /^[A-Za-z]{2}\./.test(recipient.trim())
      let contactIds: string[] = []
      if (isBsuid) {
        const { data, error } = await db
          .from('contacts')
          .select('id')
          .eq('account_id', accountId)
          .eq('wa_user_id', recipient.trim())
        if (error) throw new Error(error.message)
        contactIds = (data ?? []).map((c) => c.id)
      } else {
        const d = digits(recipient)
        // Phone variants (trunk prefix) differ in the leading digits only;
        // match on the last 9 digits, then confirm in memory.
        const tail = d.slice(-9)
        const { data, error } = await db
          .from('contacts')
          .select('id, phone')
          .eq('account_id', accountId)
          .like('phone', `%${tail}`)
        if (error) throw new Error(error.message)
        contactIds = (data ?? []).filter((c) => digits(c.phone ?? '').endsWith(tail)).map((c) => c.id)
      }
      if (contactIds.length === 0) return null

      const { data: convs, error: convErr } = await db
        .from('conversations')
        .select('id, bot_paused_until, last_inbound_at, updated_at')
        .eq('account_id', accountId)
        .in('contact_id', contactIds)
        .order('updated_at', { ascending: false })
        .limit(1)
      if (convErr) throw new Error(convErr.message)
      const c = convs?.[0]
      return c ? { id: c.id, botPausedUntil: c.bot_paused_until, lastInboundAt: c.last_inbound_at } : null
    },

    async countRecentAutomatedSends({ accountId, recipient, sinceIso }) {
      const { count, error } = await admin()
        .from('outbound_audit')
        .select('id', { count: 'exact', head: true })
        .eq('account_id', accountId)
        .eq('recipient', recipient)
        .eq('decision', 'sent')
        .in('origin', [...AUTOMATED_ORIGINS])
        .gte('created_at', sinceIso)
      if (error) throw new Error(error.message)
      return count ?? 0
    },

    async recordAudit(row) {
      const { error } = await admin().from('outbound_audit').insert({
        account_id: row.accountId,
        phone_number_id: row.phoneNumberId,
        recipient: row.recipient,
        conversation_id: row.conversationId,
        origin: row.origin,
        message_type: row.messageType,
        decision: row.decision,
        reason: row.reason,
        preview: row.preview,
      })
      if (error) throw new Error(error.message)
    },
  }
}

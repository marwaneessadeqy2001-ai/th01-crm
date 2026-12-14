import { createClient, type SupabaseClient } from '@supabase/supabase-js'

import { LOOP_MAX_AUTOMATED_SENDS, LOOP_WINDOW_MS, WINDOW_MS, type OutboundPolicyStore } from './outbound-guard'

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
    async gate(args) {
      const { data, error } = await admin().rpc('outbound_gate', {
        p_phone_number_id: args.phoneNumberId,
        p_conversation_id: args.conversationId,
        p_recipient: args.recipient,
        p_origin: args.origin,
        p_message_type: args.messageType,
        p_preview: args.preview,
        p_test_recipient: args.testRecipient,
        p_automated: args.automated,
        p_window_exempt: args.windowExempt,
        p_window_seconds: WINDOW_MS / 1000,
        p_loop_window_seconds: LOOP_WINDOW_MS / 1000,
        p_loop_max: LOOP_MAX_AUTOMATED_SENDS,
      })
      // PGRST202: migration 074 is not applied. Anything else fails closed.
      if (error?.code === 'PGRST202') return null
      if (error) throw new Error(error.message)
      if (!data) return null
      const r = data as { allowed: boolean; reason: never; audit_id?: number }
      return { allowed: r.allowed === true, reason: r.reason ?? null, auditId: r.audit_id ?? null }
    },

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

    async reserveSend(row) {
      // Migration 072: lock per (account, recipient), count, insert — one transaction.
      const { data, error } = await admin().rpc('outbound_reserve_send', {
        p_account_id: row.accountId,
        p_phone_number_id: row.phoneNumberId,
        p_recipient: row.recipient,
        p_conversation_id: row.conversationId,
        p_origin: row.origin,
        p_message_type: row.messageType,
        p_preview: row.preview,
        p_loop_window_seconds: row.loop?.windowSeconds ?? 0,
        p_loop_max: row.loop?.max ?? null,
      })
      if (error) throw new Error(error.message)
      const r = (Array.isArray(data) ? data[0] : data) as { audit_id: number; allowed: boolean } | undefined
      if (!r) throw new Error('outbound_reserve_send returned nothing')
      return { auditId: r.audit_id, allowed: r.allowed === true }
    },

    async finalizeSend(auditId, outcome, reason) {
      const { error } = await admin()
        .from('outbound_audit')
        .update({ decision: outcome, reason })
        .eq('id', auditId)
        .eq('decision', 'pending')
      if (error) throw new Error(error.message)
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

import type { SupabaseClient } from '@supabase/supabase-js'
import { findExistingContact } from '@/lib/contacts/dedupe'

/**
 * Meta `user_preferences` webhook: a customer stopped (or resumed) marketing messages. A stop
 * records a follow-up opt-out through migration 078's `followup_opt_out_set`, which also cancels the
 * contact's scheduled follow-ups. A resume is deliberately NOT acted on: only a person can clear an
 * opt-out (`followup_opt_out_clear` is for signed-in staff). Nothing here sends a message.
 *
 * The account comes from the signed webhook's phone_number_id (resolved by the caller); a contact is
 * only ever looked up inside that account, by phone (wa_id) or business-scoped user id.
 */
export const OPT_OUT_SOURCE = 'meta_user_preferences'

export interface UserPreferencesResult {
  optedOut: number
  /** resume, other categories, malformed entries: deliberately not acted on */
  ignored: number
  /** no contact of this account matches */
  unmatched: number
  failed: number
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)

async function findContactId(db: SupabaseClient, accountId: string, waId: string | null, userId: string | null): Promise<string | null> {
  if (waId) {
    const c = await findExistingContact(db, accountId, waId)
    if (c) return c.id
  }
  if (userId) {
    const { data, error } = await db.from('contacts').select('id')
      .eq('account_id', accountId).eq('wa_user_id', userId).maybeSingle()
    if (error) throw new Error('contact lookup failed')
    if (data?.id) return data.id as string
  }
  return null
}

export async function processUserPreferences(db: SupabaseClient, accountId: string, value: unknown): Promise<UserPreferencesResult> {
  const result: UserPreferencesResult = { optedOut: 0, ignored: 0, unmatched: 0, failed: 0 }
  const list = isRecord(value) && Array.isArray(value.user_preferences) ? value.user_preferences : []
  for (const raw of list) {
    if (!isRecord(raw) || raw.category !== 'marketing_messages' || raw.value !== 'stop') {
      result.ignored++
      continue
    }
    try {
      const contactId = await findContactId(db, accountId, str(raw.wa_id), str(raw.user_id))
      if (!contactId) {
        result.unmatched++
        continue
      }
      const { error } = await db.rpc('followup_opt_out_set', {
        p_account: accountId, p_contact: contactId, p_source: OPT_OUT_SOURCE, p_role: 'system', p_actor_id: null,
      })
      if (error) {
        result.failed++
        continue
      }
      result.optedOut++ // idempotent in SQL: a repeated stop records nothing new
    } catch {
      result.failed++
    }
  }
  return result
}

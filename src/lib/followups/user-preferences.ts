import type { SupabaseClient } from '@supabase/supabase-js'
import { pickBestPhoneMatch } from '@/lib/contacts/dedupe'
import { msLeft, withDeadline } from '@/lib/deadline'
import { normalizePhone, phoneVariants } from '@/lib/whatsapp/phone-utils'

/**
 * Meta `user_preferences` webhook: a customer stopped (or resumed) marketing messages. A stop
 * records a follow-up opt-out through migration 078's `followup_opt_out_set`, which also cancels the
 * contact's scheduled follow-ups. A resume is deliberately NOT acted on: only a person can clear an
 * opt-out (`followup_opt_out_clear` is for signed-in staff). Nothing here sends a message.
 *
 * The account comes from the signed webhook's phone_number_id (resolved by the caller); a contact is
 * only ever looked up inside that account, by phone (wa_id) or business-scoped user id.
 *
 * Reliability (T-015): a database error is NEVER reported as "unmatched". The contact lookup here is
 * strict (the shared `findExistingContact` turns errors into null, so it is not used). Each entry is
 * retried a few times, and what still fails is counted in `failed`; the webhook then answers 503 so
 * Meta redelivers the notification. Every step is idempotent (SQL: ON CONFLICT DO NOTHING, job
 * cancellation only touches live jobs), so a retry or a redelivery never records anything twice.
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

/** Lookup by phone variants, or by business-scoped user id. Throws on any database error. */
async function findContactIdStrict(db: SupabaseClient, accountId: string, waId: string | null, userId: string | null, deadline?: number): Promise<string | null> {
  if (waId) {
    const normalized = normalizePhone(waId)
    if (normalized) {
      const { data, error } = await withDeadline(() => db.from('contacts').select('*')
        .eq('account_id', accountId).in('phone_normalized', phoneVariants(normalized)), deadline)
      if (error || !data) throw new Error('contact lookup failed')
      const hit = pickBestPhoneMatch(data as { id: string; phone: string }[], waId)
      if (hit) return hit.id
    }
  }
  if (userId) {
    const { data, error } = await withDeadline(() => db.from('contacts').select('id')
      .eq('account_id', accountId).eq('wa_user_id', userId).maybeSingle(), deadline)
    if (error) throw new Error('contact lookup failed')
    if (data?.id) return data.id as string
  }
  return null
}

export interface ProcessOptions {
  /** attempts per entry for a lookup or write error (default 3) */
  attempts?: number
  /** pause between attempts, ms (default 150 then 450) */
  sleep?: (ms: number) => Promise<void>
  /**
   * One shared budget (epoch ms) for everything here: no lookup, write or backoff starts after it, a
   * step still running at the deadline is abandoned, and entries not finished count as failed.
   */
  deadline?: number
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

async function optOutOnce(db: SupabaseClient, accountId: string, raw: Record<string, unknown>, deadline?: number): Promise<'opted_out' | 'unmatched'> {
  const contactId = await findContactIdStrict(db, accountId, str(raw.wa_id), str(raw.user_id), deadline)
  if (!contactId) return 'unmatched'
  const { error } = await withDeadline(() => db.rpc('followup_opt_out_set', {
    p_account: accountId, p_contact: contactId, p_source: OPT_OUT_SOURCE, p_role: 'system', p_actor_id: null,
  }), deadline)
  if (error) throw new Error('opt-out write failed')
  return 'opted_out' // idempotent in SQL: a repeated stop records nothing new
}

export async function processUserPreferences(db: SupabaseClient, accountId: string, value: unknown, opts: ProcessOptions = {}): Promise<UserPreferencesResult> {
  const attempts = Math.max(1, opts.attempts ?? 3)
  const sleep = opts.sleep ?? defaultSleep
  const result: UserPreferencesResult = { optedOut: 0, ignored: 0, unmatched: 0, failed: 0 }
  const list = isRecord(value) && Array.isArray(value.user_preferences) ? value.user_preferences : []
  for (const raw of list) {
    if (!isRecord(raw) || raw.category !== 'marketing_messages' || raw.value !== 'stop') {
      result.ignored++
      continue
    }
    let outcome: 'opted_out' | 'unmatched' | 'failed' = 'failed'
    for (let i = 0; i < attempts; i++) {
      if (msLeft(opts.deadline) <= 0) break // checked before EVERY attempt, the first of each entry included
      if (i > 0) {
        const wait = 150 * 3 ** (i - 1)
        if (msLeft(opts.deadline) <= wait) break // no time left for another attempt after the pause
        await sleep(wait)
        if (msLeft(opts.deadline) <= 0) break
      }
      try {
        outcome = await optOutOnce(db, accountId, raw, opts.deadline)
        break
      } catch {
        outcome = 'failed'
      }
    }
    if (outcome === 'opted_out') result.optedOut++
    else if (outcome === 'unmatched') result.unmatched++
    else result.failed++
  }
  return result
}

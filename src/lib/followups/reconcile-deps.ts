import type { SupabaseClient } from '@supabase/supabase-js'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { decrypt } from '@/lib/whatsapp/encryption'
import { metaApiBase } from '@/lib/whatsapp/meta-version'
import { digits, type AnalyticsRequest, type ReconcileDeps, type TargetListing } from './reconcile'

const TIMEOUT_MS = 15_000
/** Page size and safety cap of the account listing (cap = 100 pages: beyond it coverage is uncertain and the pass blocks). */
export const LIST_PAGE = 50
export const MAX_LIST_PAGES = 100
const PASS_BUDGET_MS = 45_000

/** True only when the owner switched live reconciliation on; off by default (read-only Graph calls). */
export const reconcileEnabled = () => process.env.FOLLOWUP_RECONCILE_ENABLED === 'true'

/**
 * Production wiring. Read-only Graph calls with the account's own token: the display number of its own
 * phone, and pricing_analytics on its own WABA filtered to that one phone. The token only goes to
 * graph.facebook.com (paging URLs are checked by the caller). Not exercised against live Meta yet.
 */
export function reconcileDeps(db: SupabaseClient = supabaseAdmin()): ReconcileDeps {
  const tokens = new Map<string, string>()
  const base = metaApiBase()

  async function get(url: string, token: string): Promise<unknown> {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (!res.ok) throw new Error(`Graph ${res.status}`)
    return res.json()
  }

  return {
    now: () => new Date(),

    budgetMs: PASS_BUDGET_MS,

    async listTargets() {
      // Keyset pagination over the unique account_id: deterministic, no row skipped or repeated, and it
      // does not trust a short page (the server may cap page size), so it runs until an empty page.
      const out: TargetListing = { targets: [], unresolved: [] }
      let cursor: string | null = null
      for (let pageNo = 0; ; pageNo++) {
        if (pageNo >= MAX_LIST_PAGES) throw new Error('too many accounts to list') // coverage uncertain: fail closed
        let q = db.from('followup_settings').select('account_id, timezone')
          .eq('enabled', true).eq('quota_requires_reconciliation', true)
          .order('account_id', { ascending: true }).limit(LIST_PAGE)
        if (cursor) q = q.gt('account_id', cursor)
        const { data: settings, error } = await q
        if (error) throw new Error('settings read failed') // never "no accounts"
        if (!settings?.length) break
        const ids = settings.map((s) => s.account_id as string)
        const { data: cfgs, error: cfgError } = await db.from('whatsapp_config')
          .select('account_id, phone_number_id, waba_id, access_token').in('account_id', ids).eq('status', 'connected')
        if (cfgError) throw new Error('config read failed')
        const byAccount = new Map<string, Record<string, unknown>[]>()
        for (const c of cfgs ?? []) {
          const list = byAccount.get(c.account_id as string) ?? []
          list.push(c as Record<string, unknown>)
          byAccount.set(c.account_id as string, list)
        }
        for (const s of settings) {
          const accountId = s.account_id as string
          const rows = byAccount.get(accountId) ?? []
          if (rows.length === 0) { out.unresolved.push({ accountId, reason: 'no_connected_config' }); continue }
          if (rows.length > 1) { out.unresolved.push({ accountId, reason: 'ambiguous_config' }); continue }
          const cfg = rows[0]
          if (!cfg.waba_id || !cfg.phone_number_id || !cfg.access_token) { out.unresolved.push({ accountId, reason: 'incomplete_config' }); continue }
          try {
            tokens.set(accountId, decrypt(cfg.access_token as string))
          } catch {
            out.unresolved.push({ accountId, reason: 'token_unreadable' }) // reason only: never the token
            continue
          }
          out.targets.push({ accountId, phoneNumberId: cfg.phone_number_id as string, wabaId: cfg.waba_id as string, timezone: s.timezone as string })
        }
        cursor = ids[ids.length - 1]
      }
      return out
    },

    // All of one account's quota rows: used when the account cannot be reconciled at all.
    async invalidateAccount(accountId) {
      const { error } = await db.from('messaging_quota').update({ reconciled_at: null })
        .eq('account_id', accountId).not('reconciled_at', 'is', null)
      if (error) throw new Error('invalidate failed')
    },

    async displayNumber(t) {
      const body = await get(`${base}/${t.phoneNumberId}?fields=display_phone_number`, tokens.get(t.accountId) ?? '') as { display_phone_number?: string }
      return digits(body.display_phone_number) || null
    },

    async readQuota(t, period) {
      const { data, error } = await db.from('messaging_quota').select('confirmed_free, meta_reported_free, reconciled_at')
        .eq('account_id', t.accountId).eq('phone_number_id', t.phoneNumberId).eq('period_start', period).maybeSingle()
      if (error) throw new Error('quota read failed') // an error is never zero usage
      return data ? {
        confirmed_free: data.confirmed_free as number,
        meta_reported_free: (data.meta_reported_free as number | null) ?? null,
        reconciled_at: (data.reconciled_at as string | null) ?? null,
      } : null
    },

    // One column, one phone and month, scoped by account. 078 then reads NULL as quota uncertain.
    async invalidate(t, period) {
      const { error } = await db.from('messaging_quota').update({ reconciled_at: null })
        .eq('account_id', t.accountId).eq('phone_number_id', t.phoneNumberId).eq('period_start', period)
      if (error) throw new Error('invalidate failed')
    },

    async fetchPage(t, req: AnalyticsRequest | { next: string }) {
      const token = tokens.get(t.accountId) ?? ''
      if ('next' in req) return get(req.next, token)
      const fields = `pricing_analytics.start(${req.start}).end(${req.end}).granularity(MONTHLY)`
        + `.phone_numbers(${req.displayNumber}).metric_types(VOLUME).dimensions(PHONE,PRICING_CATEGORY,PRICING_TYPE)`
      return get(`${base}/${t.wabaId}?fields=${encodeURIComponent(fields)}`, token)
    },

    async apply(t, period, rows, fetchedAt) {
      const { error } = await db.rpc('quota_apply_reconciliation', {
        p_account: t.accountId, p_phone: t.phoneNumberId, p_period: period,
        p_rows: rows.map((r) => ({ pricing_type: r.pricing_type, pricing_category: r.pricing_category, volume: r.volume })),
        p_fetched_at: fetchedAt.toISOString(),
      })
      if (error) throw new Error('apply failed')
    },
  }
}

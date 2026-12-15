import type { SupabaseClient } from '@supabase/supabase-js'
import {
  canAdvanceMessageStatus,
  furthestReachableStatus,
  isMessageStatus,
  statusesAdvanceableTo,
} from './message-status'

export interface MessageStatusFailure {
  code: number
  title: string
  details: string | null
}

/**
 * Meta's `pricing` object on a status webhook (`type`, `category`,
 * `subtype`, `pricing_model`). Stored verbatim on the message so the
 * follow-up quota logic (migration 078) can count free-tier deliveries.
 * The phone number needs no column here: the 078 trigger resolves it from
 * the account's WhatsApp config.
 */
export interface MessagePricing {
  type: string | null
  category: string | null
  subtype: string | null
  model: string | null
}

export interface IncomingMessageStatus {
  wamid: string
  status: string
  failure: MessageStatusFailure | null
  statusAt: string | null
  /** Absent or null when Meta sent no (usable) pricing; columns are then left untouched. */
  pricing?: MessagePricing | null
}

const PRICING_VALUE_MAX = 64

function pricingText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text && text.length <= PRICING_VALUE_MAX ? text : null
}

/** Reads Meta's `pricing` object defensively; anything unusable becomes null. */
export function parseMessagePricing(raw: unknown): MessagePricing | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const p = raw as Record<string, unknown>
  const pricing: MessagePricing = {
    type: pricingText(p.type),
    category: pricingText(p.category),
    subtype: pricingText(p.subtype),
    model: pricingText(p.pricing_model),
  }
  return Object.values(pricing).some((v) => v !== null) ? pricing : null
}

/**
 * Column patch for a pricing object. Only non-null fields are included, so
 * a status without pricing never overwrites stored values and, before
 * migration 078, never references columns that do not exist.
 */
function pricingPatch(pricing: MessagePricing | null | undefined): Record<string, string> {
  const patch: Record<string, string> = {}
  if (!pricing) return patch
  if (pricing.type) patch.pricing_type = pricing.type
  if (pricing.category) patch.pricing_category = pricing.category
  if (pricing.subtype) patch.pricing_subtype = pricing.subtype
  if (pricing.model) patch.pricing_model = pricing.model
  return patch
}

function pricingFromRow(row: object): MessagePricing | null {
  const r = row as Record<string, unknown>
  return parseMessagePricing({
    type: r.pricing_type,
    category: r.pricing_category,
    subtype: r.pricing_subtype,
    pricing_model: r.pricing_model,
  })
}

export interface AdvancedMessage {
  id: string
  conversation_id: string
}

interface AccountMessage extends AdvancedMessage {
  status: string
}

interface PendingStatusRow {
  status: string
  error_code: number | null
  error_title: string | null
  error_details: string | null
  pricing_type?: string | null
  pricing_category?: string | null
  pricing_subtype?: string | null
  pricing_model?: string | null
}

export const PENDING_STATUS_TTL_MS = 24 * 60 * 60 * 1000

async function findAccountMessages(
  db: SupabaseClient,
  accountId: string,
  wamid: string,
): Promise<AccountMessage[] | null> {
  const { data, error } = await db
    .from('messages')
    .select('id, conversation_id, status, conversations!inner(account_id)')
    .eq('message_id', wamid)
    .eq('conversations.account_id', accountId)

  if (error) {
    console.error('[message-status] message lookup failed:', error.message)
    return null
  }
  return (data ?? []) as AccountMessage[]
}

async function advanceMessages(
  db: SupabaseClient,
  rows: AccountMessage[],
  status: string,
  failure: MessageStatusFailure | null,
  pricing: MessagePricing | null = null,
): Promise<AdvancedMessage[]> {
  const ids = rows
    .filter((row) => canAdvanceMessageStatus(row.status, status))
    .map((row) => row.id)
  if (ids.length === 0) return []

  const patch: Record<string, unknown> = { status, ...pricingPatch(pricing) }
  if (status === 'failed' && failure) {
    patch.error_code = failure.code
    patch.error_title = failure.title
    patch.error_details = failure.details
  }

  const { data, error } = await db
    .from('messages')
    .update(patch)
    .in('id', ids)
    .in('status', statusesAdvanceableTo(status))
    .select('id, conversation_id')

  if (error) {
    console.error('[message-status] status update failed:', error.message)
    return []
  }
  return (data ?? []) as AdvancedMessage[]
}

async function storePendingStatus(
  db: SupabaseClient,
  accountId: string,
  incoming: IncomingMessageStatus,
): Promise<void> {
  const { error } = await db.from('pending_message_statuses').upsert(
    {
      account_id: accountId,
      wamid: incoming.wamid,
      status: incoming.status,
      error_code: incoming.failure?.code ?? null,
      error_title: incoming.failure?.title ?? null,
      error_details: incoming.failure?.details ?? null,
      status_at: incoming.statusAt,
      ...pricingPatch(incoming.pricing),
    },
    { onConflict: 'account_id,wamid,status', ignoreDuplicates: true },
  )
  if (error) {
    console.error('[message-status] parking early status failed:', error.message)
    return
  }

  const { error: pruneError } = await db
    .from('pending_message_statuses')
    .delete()
    .lt('created_at', new Date(Date.now() - PENDING_STATUS_TTL_MS).toISOString())
  if (pruneError) {
    console.error('[message-status] pruning stale early statuses failed:', pruneError.message)
  }
}

export async function applyPendingMessageStatuses(
  db: SupabaseClient,
  accountId: string,
  wamid: string,
): Promise<AdvancedMessage[]> {
  if (!wamid) return []

  const { data: pending, error } = await db
    .from('pending_message_statuses')
    // '*' so the pricing columns are picked up when present and the query still
    // works on a database that has not applied migration 078.
    .select('*')
    .eq('account_id', accountId)
    .eq('wamid', wamid)

  if (error) {
    console.error('[message-status] early status lookup failed:', error.message)
    return []
  }
  const parked = (pending ?? []) as PendingStatusRow[]
  if (parked.length === 0) return []

  const rows = await findAccountMessages(db, accountId, wamid)
  if (!rows || rows.length === 0) return []

  const advanced: AdvancedMessage[] = []
  for (const row of rows) {
    const target = furthestReachableStatus(
      row.status,
      parked.map((p) => p.status),
    )
    if (!target) continue
    const failed = parked.find((p) => p.status === 'failed')
    const failure =
      target === 'failed' && failed && failed.error_code !== null
        ? {
            code: failed.error_code,
            title: failed.error_title ?? '',
            details: failed.error_details,
          }
        : null
    // Prefer the pricing parked with the status being applied, else any parked pricing.
    const pricing =
      pricingFromRow(parked.find((p) => p.status === target) ?? {}) ??
      parked.map((p) => pricingFromRow(p)).find((p) => p !== null) ??
      null
    advanced.push(...(await advanceMessages(db, [row], target, failure, pricing)))
  }

  const { error: clearError } = await db
    .from('pending_message_statuses')
    .delete()
    .eq('account_id', accountId)
    .eq('wamid', wamid)
  if (clearError) {
    console.error('[message-status] clearing applied early statuses failed:', clearError.message)
  }

  return advanced
}

export async function applyMessageStatus(
  db: SupabaseClient,
  accountId: string,
  incoming: IncomingMessageStatus,
): Promise<AdvancedMessage[]> {
  if (!isMessageStatus(incoming.status)) return []
  const rows = await findAccountMessages(db, accountId, incoming.wamid)
  if (!rows) return []
  if (rows.length > 0) {
    return advanceMessages(db, rows, incoming.status, incoming.failure, incoming.pricing ?? null)
  }

  await storePendingStatus(db, accountId, incoming)
  return applyPendingMessageStatuses(db, accountId, incoming.wamid)
}

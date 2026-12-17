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

// Supabase can return an error or reject the request. Keep billing failures
// out of the broadcast path and avoid logging webhook payloads or identities.
async function tryWrite<T extends { error: unknown }>(
  operation: string,
  write: () => PromiseLike<T>,
  onFailure?: (operation: string) => void,
): Promise<T | null> {
  try {
    const result = await write()
    if (!result.error) return result
  } catch {
    // A transport failure may have occurred after commit. Any status retry
    // must still be conditional on the current database status.
  }
  console.error('[message-status] write failed:', operation)
  onFailure?.(operation)
  return null
}

// A webhook may lose the status race but still carry new billing evidence.
// Each predicate is checked by Postgres at write time. Never synthesize a
// status change to fire 078: late quota accounting needs a separate DB trigger.
async function fillMissingPricing(
  db: SupabaseClient,
  ids: string[],
  pricing: Record<string, string>,
  onFailure?: (operation: string) => void,
): Promise<void> {
  if (!ids.length) return
  await Promise.all(Object.entries(pricing).map(async ([column, value]) => {
    await tryWrite('message pricing', () => db.from('messages')
      .update({ [column]: value }).in('id', ids).is(column, null), onFailure)
  }))
}

async function advanceMessages(
  db: SupabaseClient,
  rows: AccountMessage[],
  status: string,
  failure: MessageStatusFailure | null,
  pricing: MessagePricing | null = null,
  onStatusFailure?: () => void,
  onFailure?: (operation: string) => void,
): Promise<AdvancedMessage[]> {
  const ids = rows
    .filter((row) => canAdvanceMessageStatus(row.status, status))
    .map((row) => row.id)
  const fields = pricingPatch(pricing)
  const allIds = rows.map((row) => row.id)
  if (!ids.length) {
    await fillMissingPricing(db, allIds, fields, onFailure)
    return []
  }

  const patch: Record<string, unknown> = { status }
  if (status === 'failed' && failure) {
    patch.error_code = failure.code
    patch.error_title = failure.title
    patch.error_details = failure.details
  }

  // Keep the single update for fresh deliveries. When some fields already
  // exist, fill gaps first, then retry the guarded status transition alone.
  const writeStatus = (targets: string[], extra: Record<string, string>) =>
    tryWrite('message status', () => {
      let update = db.from('messages').update({ ...patch, ...extra })
        .in('id', targets).in('status', statusesAdvanceableTo(status))
      for (const column of Object.keys(extra)) update = update.is(column, null)
      return update.select('id, conversation_id')
    }, onFailure)

  const first = await writeStatus(ids, fields)
  const advanced = (first?.data ?? []) as AdvancedMessage[]
  if (!Object.keys(fields).length) {
    if (!first) onStatusFailure?.()
    return advanced
  }

  const remaining = allIds.filter((id) => !advanced.some((row) => row.id === id))
  // If the combined statement failed, prioritize the plain status write.
  // A committed but unacknowledged status cannot advance a second time.
  if (first) await fillMissingPricing(db, remaining, fields, onFailure)
  const retry = remaining.filter((id) => ids.includes(id))
  if (!retry.length) return advanced
  const result = await writeStatus(retry, {})
  if (!result) onStatusFailure?.()
  if (!first) await fillMissingPricing(db, remaining, fields, onFailure)
  return advanced.concat(result?.data ?? [])
}

async function storePendingStatus(
  db: SupabaseClient,
  accountId: string,
  incoming: IncomingMessageStatus,
): Promise<void> {
  const fields = pricingPatch(incoming.pricing)
  const park = (extra: Record<string, string>) => tryWrite('park status', () =>
    db.from('pending_message_statuses').upsert({
      account_id: accountId,
      wamid: incoming.wamid,
      status: incoming.status,
      error_code: incoming.failure?.code ?? null,
      error_title: incoming.failure?.title ?? null,
      error_details: incoming.failure?.details ?? null,
      status_at: incoming.statusAt,
      ...extra,
    }, { onConflict: 'account_id,wamid,status', ignoreDuplicates: true }))
  if (!(await park(fields)) && (!Object.keys(fields).length || !(await park({})))) return

  // ON CONFLICT DO NOTHING preserves the original failure and timestamp.
  // Fill missing fields on duplicates without replacing earlier evidence.
  await Promise.all(Object.entries(fields).map(async ([column, value]) => {
    await tryWrite('parked pricing', () => db.from('pending_message_statuses').update({ [column]: value })
      .eq('account_id', accountId).eq('wamid', incoming.wamid)
      .eq('status', incoming.status).is(column, null))
  }))

  const { error: pruneError } = await db
    .from('pending_message_statuses')
    .delete()
    .lt('created_at', new Date(Date.now() - PENDING_STATUS_TTL_MS).toISOString())
  if (pruneError) {
    console.error('[message-status] pruning stale early statuses failed:', pruneError.message)
  }
}

/**
 * Outcome of a replay of early statuses. `failures` is empty when the replay did
 * everything it set out to do, including when there was nothing parked
 * (`pending: 0`). Any entry means a database error or an unapplied status:
 * parked evidence is kept where a later replay can use it, and a repeat is safe
 * (transitions are guarded, pricing only fills empty columns).
 */
export interface PendingReplayResult {
  advanced: AdvancedMessage[]
  /** Parked statuses found for this wamid. */
  pending: number
  failures: string[]
}

/**
 * Same work as applyPendingMessageStatuses, but a database failure is reported
 * instead of looking like "nothing to do". Use it where a missed replay matters.
 */
export async function replayPendingMessageStatuses(
  db: SupabaseClient,
  accountId: string,
  wamid: string,
): Promise<PendingReplayResult> {
  const result: PendingReplayResult = { advanced: [], pending: 0, failures: [] }
  if (!wamid) return result
  const fail = (what: string) => { result.failures.push(what) }

  const { data: pending, error } = await db
    .from('pending_message_statuses')
    // '*' so the pricing columns are picked up when present and the query still
    // works on a database that has not applied migration 078.
    .select('*')
    .eq('account_id', accountId)
    .eq('wamid', wamid)

  if (error) {
    console.error('[message-status] early status lookup failed:', error.message)
    fail('early status lookup')
    return result
  }
  const parked = (pending ?? []) as PendingStatusRow[]
  result.pending = parked.length
  if (parked.length === 0) return result

  const rows = await findAccountMessages(db, accountId, wamid)
  if (!rows) {
    fail('message lookup')
    return result
  }
  if (rows.length === 0) {
    fail('message not found')
    return result
  }

  let statusFailed = false
  const advanced = result.advanced
  for (const row of rows) {
    const target = furthestReachableStatus(
      row.status,
      parked.map((p) => p.status),
    )

    const failed = parked.find((p) => p.status === 'failed')
    const failure =
      target === 'failed' && failed && failed.error_code !== null
        ? {
            code: failed.error_code,
            title: failed.error_title ?? '',
            details: failed.error_details,
          }
        : null
    // Prefer the furthest successful event. Merge compatible partial
    // evidence only, in deterministic order independent of query order.
    const pricing: MessagePricing = { type: null, category: null, subtype: null, model: null }
    for (const stage of ['read', 'delivered', 'sent', 'sending', 'failed']) {
      const part = pricingFromRow(parked.find((p) => p.status === stage) ?? {})
      if (!part) continue
      if (pricing.type && part.type && pricing.type !== part.type) continue
      pricing.type ??= part.type
      pricing.category ??= part.category
      pricing.subtype ??= part.subtype
      pricing.model ??= part.model
    }
    if (target) {
      advanced.push(...(await advanceMessages(db, [row], target, failure, pricing, () => {
        statusFailed = true
      }, fail)))
    } else {
      await fillMissingPricing(db, [row.id], pricingPatch(pricing), fail)
    }
  }

  // Keep the evidence for a later replay when any write failed (status or pricing):
  // deleting it would lose what the retry needs. Every failure recorded so far is a write.
  if (statusFailed || result.failures.length) return result
  const { error: clearError } = await db
    .from('pending_message_statuses')
    .delete()
    .eq('account_id', accountId)
    .eq('wamid', wamid)
  if (clearError) {
    console.error('[message-status] clearing applied early statuses failed:', clearError.message)
    fail('clearing applied statuses')
  }

  return result
}

export async function applyPendingMessageStatuses(
  db: SupabaseClient,
  accountId: string,
  wamid: string,
): Promise<AdvancedMessage[]> {
  return (await replayPendingMessageStatuses(db, accountId, wamid)).advanced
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
  const advanced = await applyPendingMessageStatuses(db, accountId, incoming.wamid)
  // Another worker may have consumed the parked row between the original
  // lookup and enrichment. Replay against the account-scoped message only.
  if (incoming.pricing && !advanced.length) {
    const current = await findAccountMessages(db, accountId, incoming.wamid)
    if (current?.length) return advanceMessages(db, current, incoming.status, incoming.failure, incoming.pricing)
  }
  return advanced
}

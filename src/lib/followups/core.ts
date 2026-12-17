import { MetaApiError } from '@/lib/whatsapp/meta-api'
import { isOutboundBlockedError } from '@/lib/whatsapp/outbound-guard'

// Pure parts of the follow-up runner (migrations 078/079). No I/O here.

export type FollowupAction =
  | { type: 'send_message'; text: string }
  | { type: 'add_tag' | 'remove_tag'; tag_id: string }
  | { type: 'create_task'; reason?: string }
  | { type: 'set_order_stage'; stage: string }

/** One element of followup_claim_due()'s result. */
export interface ClaimedJob {
  job_id: string
  account_id: string
  deal_id: string
  contact_id: string
  conversation_id: string
  phone_number_id: string
  cost_class: 'free' | 'free_entry_point'
  actions: unknown
  deadline_at: string
  attempt: number
}

/** Valid actions only; anything malformed is dropped (the DB validates on write too). */
export function parseActions(raw: unknown): FollowupAction[] {
  if (!Array.isArray(raw)) return []
  const out: FollowupAction[] = []
  for (const a of raw) {
    if (!a || typeof a !== 'object') continue
    const r = a as Record<string, unknown>
    if (r.type === 'send_message' && typeof r.text === 'string' && r.text.trim()) {
      out.push({ type: 'send_message', text: r.text })
    } else if ((r.type === 'add_tag' || r.type === 'remove_tag') && typeof r.tag_id === 'string') {
      out.push({ type: r.type, tag_id: r.tag_id })
    } else if (r.type === 'create_task') {
      out.push({ type: 'create_task', reason: typeof r.reason === 'string' ? r.reason : undefined })
    } else if (r.type === 'set_order_stage' && typeof r.stage === 'string') {
      out.push({ type: 'set_order_stage', stage: r.stage })
    }
  }
  return out
}

export interface RenderValues {
  'product.name'?: string | null
  'contact.name'?: string | null
  'contact.first_name'?: string | null
}

/** Fills {{placeholders}}. Returns null when any is unknown or empty: never send a raw `{{...}}`. */
export function renderText(template: string, values: RenderValues): string | null {
  let ok = true
  const text = template.replace(/\{\{\s*([a-z_.]+)\s*\}\}/gi, (_m, key: string) => {
    const v = (values as Record<string, string | null | undefined>)[key.toLowerCase()]
    if (typeof v !== 'string' || !v.trim()) {
      ok = false
      return ''
    }
    return v.trim()
  })
  if (!ok || /\{\{|\}\}/.test(text) || !text.trim()) return null
  return text.trim()
}

export function firstName(name: string | null | undefined): string | null {
  const t = (name ?? '').trim().split(/\s+/)[0]
  return t || null
}

export type SendOutcome =
  | { outcome: 'accepted'; wamid: string }
  | { outcome: 'blocked'; reason: string }
  | { outcome: 'rejected'; reason: string; errorCode: number | null }
  | { outcome: 'unknown'; reason: string }

/**
 * What a failed send means. Only a refusal we KNOW happened before Meta saw the
 * message (our guard) or a definite Meta client error counts as "not sent".
 * Everything else, including 5xx, 408, network errors and timeouts, is unknown:
 * the message may exist, so it is never sent again.
 */
export function classifySendError(err: unknown): SendOutcome {
  if (isOutboundBlockedError(err)) return { outcome: 'blocked', reason: err.reason }
  if (err instanceof MetaApiError && err.httpStatus >= 400 && err.httpStatus < 500 && err.httpStatus !== 408) {
    return { outcome: 'rejected', reason: 'rejected_by_meta', errorCode: err.code }
  }
  return { outcome: 'unknown', reason: err instanceof SendTimeoutError ? 'timeout' : 'acceptance_unknown' }
}

export class SendTimeoutError extends Error {
  constructor(ms: number) {
    super(`send did not answer within ${ms} ms`)
    this.name = 'SendTimeoutError'
  }
}

export function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SendTimeoutError(ms)), ms)
  })
  // The abandoned request may still finish; its rejection must not surface later.
  work.catch(() => {})
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}

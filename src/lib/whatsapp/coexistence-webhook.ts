/**
 * Parsing helpers for WhatsApp Coexistence webhook fields (a WhatsApp
 * Business app number that is also connected to Cloud API).
 *
 *   smb_message_echoes  — a message the BUSINESS sent from the WhatsApp
 *                         Business app (or a supported companion device).
 *                         Mirrored into the CRM as an agent message from
 *                         the phone; it must never trigger flows,
 *                         automations or AI (loop prevention).
 *   smb_app_state_sync  — contact book changes on the phone (logged only).
 *   history             — one-time chat history import (logged only).
 *   account_update      — partner removed / inactivity disconnects (logged).
 *
 * Payload shapes follow Meta's Coexistence documentation; every field is
 * read defensively because only the documented subset is relied on.
 */

export const COEXISTENCE_FIELDS = [
  'smb_message_echoes',
  'smb_app_state_sync',
  'history',
  'account_update',
] as const

export type CoexistenceField = (typeof COEXISTENCE_FIELDS)[number]

export function isCoexistenceField(field: unknown): field is CoexistenceField {
  return typeof field === 'string' && (COEXISTENCE_FIELDS as readonly string[]).includes(field)
}

/** A business-sent message echo, shaped like an inbound `messages[]` entry. */
export interface MessageEcho {
  /** Business phone number (sender). */
  from: string
  /** Customer phone number (recipient). Absent for a username-only customer. */
  to: string | null
  /** Customer business-scoped user id, when Meta provides one. */
  toUserId: string | null
  id: string
  timestamp: string
  type: string
  /** The raw echo object (text / image / document / … keyed by type). */
  raw: Record<string, unknown>
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

/**
 * Extract valid echoes from a `smb_message_echoes` change value. Entries
 * without an id, timestamp or type are dropped (cannot be deduplicated or
 * rendered).
 */
export function parseMessageEchoes(value: unknown): MessageEcho[] {
  if (!value || typeof value !== 'object') return []
  const list = (value as { message_echoes?: unknown }).message_echoes
  if (!Array.isArray(list)) return []
  const out: MessageEcho[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const e = item as Record<string, unknown>
    const id = str(e.id)
    const timestamp = str(e.timestamp)
    const type = str(e.type)
    if (!id || !timestamp || !type) continue
    out.push({
      from: str(e.from) ?? '',
      to: str(e.to),
      toUserId: str(e.to_user_id) ?? str(e.recipient_user_id),
      id,
      timestamp,
      type,
      raw: e,
    })
  }
  return out
}

/** Short, non-sensitive summary for logs of the fields we do not act on yet. */
export function summarizeCoexistenceEvent(field: CoexistenceField, value: unknown): string {
  const v = (value ?? {}) as Record<string, unknown>
  switch (field) {
    case 'account_update':
      return `account_update event=${str(v.event) ?? 'unknown'}`
    case 'history': {
      const history = Array.isArray(v.history) ? v.history : []
      const meta = (history[0] as { metadata?: { phase?: unknown; chunk_order?: unknown; progress?: unknown } } | undefined)?.metadata
      return `history chunks=${history.length} phase=${String(meta?.phase ?? '?')} progress=${String(meta?.progress ?? '?')}`
    }
    case 'smb_app_state_sync': {
      const items = Array.isArray(v.state_sync) ? v.state_sync.length : 0
      return `smb_app_state_sync items=${items}`
    }
    default:
      return field
  }
}

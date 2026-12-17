// Pure helpers for the Smart Follow-ups screens (migrations 078/079). No I/O, no React.

export const TRIGGER_STAGES = ['interested', 'preview_sent', 'purchase_intent', 'payment_info_sent'] as const
export type TriggerStage = (typeof TRIGGER_STAGES)[number]

/** followup_rules.delay_seconds CHECK. */
export const MIN_DELAY_SECONDS = 60
export const MAX_DELAY_SECONDS = 82_800
export const MAX_MESSAGE_LENGTH = 1024

export const DELAY_UNITS = ['minutes', 'hours'] as const
export type DelayUnit = (typeof DELAY_UNITS)[number]

export const VARIABLES = [
  { key: 'product.name', token: '{{product.name}}', sample: 'Pack Maths 6AP' },
  { key: 'contact.first_name', token: '{{contact.first_name}}', sample: 'Sara' },
  { key: 'contact.name', token: '{{contact.name}}', sample: 'Sara Benali' },
] as const

export function splitDelay(seconds: number): { value: number; unit: DelayUnit } {
  if (seconds >= 3600 && seconds % 3600 === 0) return { value: seconds / 3600, unit: 'hours' }
  return { value: Math.max(1, Math.round(seconds / 60)), unit: 'minutes' }
}

export function joinDelay(value: number, unit: DelayUnit): number {
  return Math.round(value * (unit === 'hours' ? 3600 : 60))
}

export interface RuleDraft {
  name: string
  trigger_stage: TriggerStage
  product_id: string | null
  delayValue: number
  delayUnit: DelayUnit
  max_attempts: number
  rearm_after_reply: boolean
  manual_task_when_blocked: boolean
  tagsPresent: string[]
  tagsAbsent: string[]
  text: string
  addTag: string | null
  removeTag: string | null
  createTask: boolean
}

export type RuleIssue = 'name' | 'delay' | 'text' | 'text_long' | 'example_text' | 'tag_overlap'

/** Placeholder rules ship with an "[EXAMPLE" marker; it must be edited out before saving. */
export const hasExampleMarker = (text: string) => /\[\s*EXAMPLE/i.test(text)

export function validateRule(d: RuleDraft): RuleIssue[] {
  const issues: RuleIssue[] = []
  if (!d.name.trim() || d.name.trim().length > 120) issues.push('name')
  const seconds = joinDelay(d.delayValue, d.delayUnit)
  if (!Number.isFinite(seconds) || seconds < MIN_DELAY_SECONDS || seconds > MAX_DELAY_SECONDS) issues.push('delay')
  if (!d.text.trim()) issues.push('text')
  else if (d.text.length > MAX_MESSAGE_LENGTH) issues.push('text_long')
  else if (hasExampleMarker(d.text)) issues.push('example_text')
  if (d.tagsPresent.some((t) => d.tagsAbsent.includes(t))) issues.push('tag_overlap')
  return issues
}

/** The row written to followup_rules. is_active is never set here: activation is its own human action. */
export function draftToRow(d: RuleDraft) {
  const actions: Record<string, unknown>[] = [{ type: 'send_message', text: d.text.trim() }]
  if (d.addTag) actions.push({ type: 'add_tag', tag_id: d.addTag })
  if (d.removeTag) actions.push({ type: 'remove_tag', tag_id: d.removeTag })
  if (d.createTask) actions.push({ type: 'create_task' })
  const conditions: Record<string, string[]> = {}
  if (d.tagsPresent.length) conditions.tags_present = d.tagsPresent
  if (d.tagsAbsent.length) conditions.tags_absent = d.tagsAbsent
  return {
    name: d.name.trim(),
    trigger_stage: d.trigger_stage,
    product_id: d.product_id,
    delay_seconds: joinDelay(d.delayValue, d.delayUnit),
    max_attempts: d.max_attempts,
    rearm_after_reply: d.rearm_after_reply,
    manual_task_when_blocked: d.manual_task_when_blocked,
    conditions,
    actions,
    // Saving a rule means a person has edited it: the example flag is cleared.
    is_example: false,
  }
}

interface RuleRow {
  name: string
  trigger_stage: string
  product_id: string | null
  delay_seconds: number
  max_attempts: number
  rearm_after_reply: boolean
  manual_task_when_blocked: boolean
  conditions: unknown
  actions: unknown
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

export function rowToDraft(r: RuleRow): RuleDraft {
  const cond = (r.conditions ?? {}) as Record<string, unknown>
  const actions = Array.isArray(r.actions) ? (r.actions as Record<string, unknown>[]) : []
  const find = (type: string) => actions.find((a) => a?.type === type)
  const { value, unit } = splitDelay(r.delay_seconds)
  return {
    name: r.name,
    trigger_stage: (TRIGGER_STAGES as readonly string[]).includes(r.trigger_stage) ? (r.trigger_stage as TriggerStage) : 'preview_sent',
    product_id: r.product_id,
    delayValue: value,
    delayUnit: unit,
    max_attempts: r.max_attempts,
    rearm_after_reply: r.rearm_after_reply,
    manual_task_when_blocked: r.manual_task_when_blocked,
    tagsPresent: strings(cond.tags_present),
    tagsAbsent: strings(cond.tags_absent),
    text: typeof find('send_message')?.text === 'string' ? (find('send_message')!.text as string) : '',
    addTag: typeof find('add_tag')?.tag_id === 'string' ? (find('add_tag')!.tag_id as string) : null,
    removeTag: typeof find('remove_tag')?.tag_id === 'string' ? (find('remove_tag')!.tag_id as string) : null,
    createTask: !!find('create_task'),
  }
}

export const emptyDraft = (): RuleDraft => ({
  name: '', trigger_stage: 'preview_sent', product_id: null, delayValue: 2, delayUnit: 'hours', max_attempts: 1,
  rearm_after_reply: false, manual_task_when_blocked: true, tagsPresent: [], tagsAbsent: [], text: '',
  addTag: null, removeTag: null, createTask: false,
})

/** Live preview with sample values; unknown variables are left visible so the author sees them. */
export function previewText(text: string): string {
  const values: Record<string, string> = Object.fromEntries(VARIABLES.map((v) => [v.key, v.sample]))
  return text.replace(/\{\{\s*([a-z_.]+)\s*\}\}/gi, (m, key: string) => values[key.toLowerCase()] ?? m)
}

export function unknownVariables(text: string): string[] {
  const known = new Set<string>(VARIABLES.map((v) => v.key))
  const out = new Set<string>()
  for (const m of text.matchAll(/\{\{\s*([a-z_.]+)\s*\}\}/gi)) if (!known.has(m[1].toLowerCase())) out.add(m[1])
  return [...out]
}

// ---- jobs, reasons, quota ----

export type JobStatus =
  | 'scheduled' | 'sending' | 'sent' | 'delivered' | 'read' | 'failed'
  | 'cancelled' | 'skipped' | 'blocked' | 'unknown_outcome'

export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'

export function statusTone(s: string): Tone {
  switch (s) {
    case 'delivered': case 'read': return 'success'
    case 'sent': case 'sending': case 'scheduled': return 'info'
    case 'failed': return 'danger'
    case 'blocked': case 'unknown_outcome': return 'warning'
    default: return 'neutral'
  }
}

/** Reason codes the SQL and runner write (078/079 + runner.ts). Others fall back to the raw code. */
export const KNOWN_REASONS = [
  'followups_disabled', 'rule_inactive', 'stage_changed', 'human_takeover', 'human_agent', 'customer_replied',
  'receipt_candidate', 'opted_out', 'condition_failed', 'window_closed', 'outside_window', 'cap_reached',
  'quiet_hours', 'quota_exhausted', 'quota_uncertain', 'no_conversation', 'rejected_by_meta', 'delivery_failed',
  'acceptance_unknown', 'not_attempted', 'cancelled_by_staff', 'confirmed_sent_by_staff', 'confirmed_not_sent_by_staff',
  'engagement_block_131049', 'paid', 'preparing', 'proof_received', 'cancelled',
] as const

/** Maps a stored reason to its i18n key under Followups.reasons, or null when unknown. */
export function reasonKey(reason: string | null | undefined): string | null {
  if (!reason) return null
  if ((KNOWN_REASONS as readonly string[]).includes(reason)) return reason
  if (/^meta_error_\d+$/.test(reason)) return 'meta_error'
  return null
}

/** Reasons that need a person: the follow-up did not (or may not) go out and says why. */
export const needsAttention = (status: string) => status === 'unknown_outcome' || status === 'blocked' || status === 'failed'

export interface QuotaRow {
  free_limit: number
  confirmed_free: number
  reserved: number
  meta_reported_free: number | null
  reconciled_at: string | null
}

export type QuotaState = 'ok' | 'uncertain' | 'exhausted'

/**
 * Mirrors what followup_claim_due decides: uncertain when reconciliation is required and missing or
 * older than quota_max_reconcile_age_hours; exhausted when the safety margin no longer fits.
 */
export function quotaState(
  q: QuotaRow | null,
  s: { quota_requires_reconciliation: boolean; quota_max_reconcile_age_hours: number; quota_safety_margin: number },
  now: Date,
): { state: QuotaState; used: number; remaining: number } {
  const limit = q?.free_limit ?? 1000
  const used = Math.max(q?.confirmed_free ?? 0, q?.meta_reported_free ?? 0)
  const remaining = Math.max(limit - used - (q?.reserved ?? 0) - s.quota_safety_margin, 0)
  const age = q?.reconciled_at ? now.getTime() - Date.parse(q.reconciled_at) : Infinity
  if (s.quota_requires_reconciliation && age > s.quota_max_reconcile_age_hours * 3600_000) return { state: 'uncertain', used, remaining }
  if (remaining < 1) return { state: 'exhausted', used, remaining }
  return { state: 'ok', used, remaining }
}

// ---- settings ---------------------------------------------------------------------------

/** Same list as the column default in migration 078. A first save must never replace it with less. */
export const DEFAULT_OPTOUT_KEYWORDS: readonly string[] = ['stop', 'unsubscribe', 'arret', 'arrêt', 'توقف', 'وقف', 'ايقاف', 'إيقاف']

/** Comma-separated text (Latin or Arabic comma) to a clean keyword list: trimmed, no blanks, no repeats. */
export function parseKeywords(text: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of text.split(/[,،]/)) {
    const w = part.trim()
    const key = w.toLowerCase()
    if (w && !seen.has(key)) { seen.add(key); out.push(w) }
  }
  return out
}

/** Values shown before a settings row exists. Must equal the column defaults of migration 078 (tested). */
export const BASE_SETTINGS = {
  enabled: false,
  window_cutoff_minutes: 1380,
  max_followups_per_order: 2,
  min_gap_minutes: 60,
  quiet_start: null as string | null,
  quiet_end: null as string | null,
  timezone: 'UTC',
  quota_safety_margin: 50,
  quota_requires_reconciliation: true,
  quota_max_reconcile_age_hours: 36,
  optout_keywords: [...DEFAULT_OPTOUT_KEYWORDS],
}

export interface SettingsFields {
  enabled: boolean
  window_cutoff_minutes: number
  max_followups_per_order: number
  min_gap_minutes: number
  quiet_start: string | null
  quiet_end: string | null
  timezone: string
  quota_safety_margin: number
  optout_keywords: string[]
}

export function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz })
    return /^[A-Za-z0-9_+/-]{1,64}$/.test(tz)
  } catch {
    return false
  }
}

export type SettingsIssue = 'window' | 'max' | 'gap' | 'margin' | 'quiet' | 'timezone' | 'keywords'

export function validateSettings(s: SettingsFields): SettingsIssue[] {
  const bad: SettingsIssue[] = []
  if (!(s.window_cutoff_minutes >= 60 && s.window_cutoff_minutes <= 1380)) bad.push('window')
  if (!(Number.isInteger(s.max_followups_per_order) && s.max_followups_per_order >= 0 && s.max_followups_per_order <= 10)) bad.push('max')
  if (!(s.min_gap_minutes >= 0 && s.min_gap_minutes <= 1380)) bad.push('gap')
  if (!(Number.isInteger(s.quota_safety_margin) && s.quota_safety_margin >= 0)) bad.push('margin')
  if ((s.quiet_start === null) !== (s.quiet_end === null)) bad.push('quiet')
  if (!validTimeZone(s.timezone)) bad.push('timezone')
  if (s.optout_keywords.length === 0) bad.push('keywords')
  return bad
}

export type SettingsSavePlan<T> = { ok: true; next: T } | { ok: false; issues: SettingsIssue[] }

/**
 * What a settings button may write. `enabled` only ever changes through enable/disable:
 * - save: the draft, with `enabled` kept as stored (a stale draft can never switch follow-ups on);
 * - enable: only with a valid draft;
 * - disable: the STORED settings with enabled=false, so invalid or unrelated draft edits are not saved.
 */
export function planSettingsSave<T extends SettingsFields>(stored: T, draft: T, intent: 'save' | 'enable' | 'disable'): SettingsSavePlan<T> {
  if (intent === 'disable') return { ok: true, next: { ...stored, enabled: false } }
  const issues = validateSettings(draft)
  if (issues.length) return { ok: false, issues }
  return { ok: true, next: { ...draft, enabled: intent === 'enable' ? true : stored.enabled } }
}

/** Columns a person edits on the settings screen. The reconciliation safety fields are never written from the UI. */
export const EDITABLE_SETTING_KEYS = [
  'window_cutoff_minutes', 'max_followups_per_order', 'min_gap_minutes', 'quiet_start', 'quiet_end',
  'timezone', 'quota_safety_margin', 'optout_keywords',
] as const

export type SettingsIntent = 'save' | 'enable' | 'disable'

export type SettingsWrite =
  | { op: 'upsert'; payload: Record<string, unknown> }
  | { op: 'update'; payload: { enabled: false } }

/**
 * The exact database write for an intent. `enabled` is part of a payload ONLY for an explicit enable,
 * so a stale tab saving an unrelated setting can never turn follow-ups back on:
 * - save: upsert of the editable fields WITHOUT `enabled` (a first row gets the column default, false);
 * - enable: upsert of the editable fields plus enabled=true (also creates a first row);
 * - disable: update of `enabled` alone.
 */
export function settingsWrite(intent: SettingsIntent, next: SettingsFields, accountId: string): SettingsWrite {
  if (intent === 'disable') return { op: 'update', payload: { enabled: false } }
  const payload: Record<string, unknown> = { account_id: accountId }
  for (const k of EDITABLE_SETTING_KEYS) payload[k] = next[k]
  if (intent === 'enable') payload.enabled = true
  return { op: 'upsert', payload }
}

// ---- action results ---------------------------------------------------------------------

/**
 * followup_cancel_job, followup_resolve_unknown and followup_task_complete return BOOLEAN: true when
 * they changed something, false when the row had already moved on. Only `true` is a success.
 */
export function rpcOutcome(res: { data?: unknown; error?: unknown | null }): 'ok' | 'error' | 'stale' {
  if (res.error) return 'error'
  return res.data === true ? 'ok' : 'stale'
}

// ---- quota period -----------------------------------------------------------------------

/** First day (YYYY-MM-01) of the current month in the account time zone, as followup__period computes it. Null if the zone is unusable. */
export function currentQuotaPeriod(now: Date, timeZone: string): string | null {
  if (!validTimeZone(timeZone)) return null
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' }).formatToParts(now)
  const y = parts.find((p) => p.type === 'year')?.value
  const m = parts.find((p) => p.type === 'month')?.value
  return y && m ? `${y}-${m}-01` : null
}

/** Only rows of the current account-time-zone month. Older months are never shown as current. */
export function selectCurrentQuota<T extends { period_start: string }>(rows: T[], now: Date, timeZone: string): T[] {
  const period = currentQuotaPeriod(now, timeZone)
  return period ? rows.filter((r) => r.period_start === period) : []
}

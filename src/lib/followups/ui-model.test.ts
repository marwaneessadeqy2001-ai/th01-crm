import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  BASE_SETTINGS, DEFAULT_OPTOUT_KEYWORDS, EDITABLE_SETTING_KEYS, settingsWrite, currentQuotaPeriod, parseKeywords, planSettingsSave, rpcOutcome, selectCurrentQuota, validateSettings,
  draftToRow, emptyDraft, hasExampleMarker, joinDelay, previewText, quotaState, reasonKey, rowToDraft,
  splitDelay, statusTone, unknownVariables, validateRule, type RuleDraft,
} from './ui-model'

const ok = (over: Partial<RuleDraft> = {}): RuleDraft => ({ ...emptyDraft(), name: 'Rappel', text: 'Bonjour {{contact.first_name}}', ...over })

describe('delay', () => {
  it('round-trips minutes and hours', () => {
    expect(splitDelay(7200)).toEqual({ value: 2, unit: 'hours' })
    expect(splitDelay(5400)).toEqual({ value: 90, unit: 'minutes' })
    expect(splitDelay(60)).toEqual({ value: 1, unit: 'minutes' })
    expect(joinDelay(90, 'minutes')).toBe(5400)
    expect(joinDelay(2, 'hours')).toBe(7200)
  })
})

describe('validateRule', () => {
  it('accepts a good rule', () => expect(validateRule(ok())).toEqual([]))
  it('enforces the database delay bounds (1 min .. 23 h)', () => {
    expect(validateRule(ok({ delayValue: 0, delayUnit: 'minutes' }))).toContain('delay')
    expect(validateRule(ok({ delayValue: 1, delayUnit: 'minutes' }))).toEqual([])
    expect(validateRule(ok({ delayValue: 23, delayUnit: 'hours' }))).toEqual([])
    expect(validateRule(ok({ delayValue: 24, delayUnit: 'hours' }))).toContain('delay')
    expect(validateRule(ok({ delayValue: Number.NaN }))).toContain('delay')
  })
  it('needs a name and a message within 1024 characters', () => {
    expect(validateRule(ok({ name: '  ' }))).toContain('name')
    expect(validateRule(ok({ text: ' ' }))).toContain('text')
    expect(validateRule(ok({ text: 'a'.repeat(1025) }))).toContain('text_long')
    expect(validateRule(ok({ text: 'a'.repeat(1024) }))).toEqual([])
  })
  it('refuses placeholder example text', () => {
    expect(hasExampleMarker('[EXAMPLE — edit before activating] hi')).toBe(true)
    expect(validateRule(ok({ text: '[EXAMPLE — edit] Bonjour' }))).toContain('example_text')
  })
  it('refuses a tag both required and forbidden', () => {
    expect(validateRule(ok({ tagsPresent: ['a'], tagsAbsent: ['a'] }))).toContain('tag_overlap')
  })
})

describe('draftToRow / rowToDraft', () => {
  it('never activates, clears the example flag and writes valid actions', () => {
    const row = draftToRow(ok({ addTag: 't1', createTask: true, tagsAbsent: ['x'], product_id: 'p1' }))
    expect(row).not.toHaveProperty('is_active')
    expect(row.is_example).toBe(false)
    expect(row.actions).toEqual([{ type: 'send_message', text: 'Bonjour {{contact.first_name}}' }, { type: 'add_tag', tag_id: 't1' }, { type: 'create_task' }])
    expect(row.conditions).toEqual({ tags_absent: ['x'] })
    expect(row.delay_seconds).toBe(7200)
    expect(row.product_id).toBe('p1')
  })
  it('only one send_message and no template or paid action is ever produced', () => {
    const types = (draftToRow(ok({ addTag: 't', removeTag: 'r', createTask: true })).actions as { type: string }[]).map((a) => a.type)
    expect(types.filter((t) => t === 'send_message')).toHaveLength(1)
    expect(types.every((t) => ['send_message', 'add_tag', 'remove_tag', 'create_task'].includes(t))).toBe(true)
  })
  it('round-trips a stored row', () => {
    const d = ok({ addTag: 't1', removeTag: 'r1', createTask: true, tagsPresent: ['a'], tagsAbsent: ['b'], delayValue: 45, delayUnit: 'minutes', max_attempts: 2, rearm_after_reply: true })
    const row = draftToRow(d)
    expect(rowToDraft(row)).toEqual(d)
  })
  it('reads an unknown stage and malformed json defensively', () => {
    const d = rowToDraft({ name: 'x', trigger_stage: 'paid', product_id: null, delay_seconds: 600, max_attempts: 1, rearm_after_reply: false, manual_task_when_blocked: true, conditions: 'nope', actions: 5 })
    expect(d.trigger_stage).toBe('preview_sent')
    expect(d.text).toBe('')
    expect(d.tagsPresent).toEqual([])
  })
})

describe('variables', () => {
  it('previews known variables and leaves unknown ones visible', () => {
    expect(previewText('Salut {{ contact.first_name }}, {{product.name}} {{foo.bar}}')).toBe('Salut Sara, Pack Maths 6AP {{foo.bar}}')
    expect(unknownVariables('{{product.name}} {{foo.bar}} {{FOO.bar}}')).toEqual(['foo.bar', 'FOO.bar'])
  })
})

describe('reasons and tones', () => {
  it('maps stored reasons to keys, Meta error codes to one key, unknown to null', () => {
    expect(reasonKey('quota_uncertain')).toBe('quota_uncertain')
    expect(reasonKey('meta_error_131050')).toBe('meta_error')
    expect(reasonKey('something_new')).toBeNull()
    expect(reasonKey(null)).toBeNull()
  })
  it('tones', () => {
    expect(statusTone('unknown_outcome')).toBe('warning')
    expect(statusTone('failed')).toBe('danger')
    expect(statusTone('read')).toBe('success')
    expect(statusTone('cancelled')).toBe('neutral')
  })
})

describe('quotaState mirrors the claim-time check', () => {
  const now = new Date('2026-11-10T12:00:00Z')
  const s = { quota_requires_reconciliation: true, quota_max_reconcile_age_hours: 36, quota_safety_margin: 50 }
  const fresh = new Date(now.getTime() - 3600_000).toISOString()
  it('uncertain without or with old reconciliation', () => {
    expect(quotaState(null, s, now).state).toBe('uncertain')
    expect(quotaState({ free_limit: 1000, confirmed_free: 0, reserved: 0, meta_reported_free: 0, reconciled_at: new Date(now.getTime() - 37 * 3600_000).toISOString() }, s, now).state).toBe('uncertain')
  })
  it('ok when fresh and room remains; the higher of confirmed and Meta counts', () => {
    const q = { free_limit: 1000, confirmed_free: 100, reserved: 5, meta_reported_free: 400, reconciled_at: fresh }
    expect(quotaState(q, s, now)).toEqual({ state: 'ok', used: 400, remaining: 545 })
  })
  it('exhausted when the margin no longer fits', () => {
    expect(quotaState({ free_limit: 1000, confirmed_free: 951, reserved: 0, meta_reported_free: null, reconciled_at: fresh }, s, now).state).toBe('exhausted')
  })
  it('without the reconciliation requirement a missing figure is not uncertain', () => {
    expect(quotaState(null, { ...s, quota_requires_reconciliation: false }, now).state).toBe('ok')
  })
})

describe('QA-014 #1 opt-out keyword defaults and editing', () => {
  const sql = readFileSync('supabase/migrations/078_smart_followups.sql', 'utf8')
  it('defaults equal the migration 078 column default, so a first save keeps them', () => {
    const body = /optout_keywords TEXT\[\] NOT NULL DEFAULT ARRAY\[([^\]]*)\]/.exec(sql)![1]
    const fromSql = [...body.matchAll(/'([^']+)'/g)].map((m) => m[1])
    expect(fromSql.length).toBeGreaterThan(0)
    expect([...DEFAULT_OPTOUT_KEYWORDS]).toEqual(fromSql)
    expect(BASE_SETTINGS.optout_keywords).toEqual(fromSql)
    expect(validateSettings(BASE_SETTINGS)).toEqual([])
  })
  it('other base values equal the migration defaults', () => {
    expect(sql).toMatch(/window_cutoff_minutes INTEGER NOT NULL DEFAULT 1380/)
    expect(sql).toMatch(/max_followups_per_order INTEGER NOT NULL DEFAULT 2/)
    expect(sql).toMatch(/min_gap_minutes INTEGER NOT NULL DEFAULT 60/)
    expect(sql).toMatch(/quota_safety_margin INTEGER NOT NULL DEFAULT 50/)
    expect(BASE_SETTINGS).toMatchObject({ window_cutoff_minutes: 1380, max_followups_per_order: 2, min_gap_minutes: 60, quota_safety_margin: 50, timezone: 'UTC', enabled: false })
  })
  it('parses comma-separated text, including Arabic commas, trimming, blanks and repeats', () => {
    expect(parseKeywords('stop, unsubscribe ,, arrêt,')).toEqual(['stop', 'unsubscribe', 'arrêt'])
    expect(parseKeywords('توقف، وقف')).toEqual(['توقف', 'وقف'])
    expect(parseKeywords('Stop, stop, STOP')).toEqual(['Stop'])
    expect(parseKeywords('  ,  ')).toEqual([])
  })
  it('an empty keyword list is invalid, so it can never replace the defaults', () => {
    expect(validateSettings({ ...BASE_SETTINGS, optout_keywords: [] })).toContain('keywords')
  })
})

describe('QA-014 #3 settings activation', () => {
  const stored = { ...BASE_SETTINGS, enabled: true }
  const bad = { ...stored, window_cutoff_minutes: 5000, timezone: 'Not/AZone', optout_keywords: [] as string[], min_gap_minutes: 7 }
  it('refuses to enable with invalid settings', () => {
    const plan = planSettingsSave({ ...BASE_SETTINGS }, { ...BASE_SETTINGS, window_cutoff_minutes: 5000 }, 'enable')
    expect(plan).toEqual({ ok: false, issues: ['window'] })
  })
  it('enables with a valid draft', () => {
    const plan = planSettingsSave({ ...BASE_SETTINGS }, { ...BASE_SETTINGS, min_gap_minutes: 90 }, 'enable')
    expect(plan.ok && plan.next).toMatchObject({ enabled: true, min_gap_minutes: 90 })
  })
  it('disabling always works and saves only the stored values, never the invalid draft', () => {
    expect(validateSettings(bad).length).toBeGreaterThan(0)
    const plan = planSettingsSave(stored, bad, 'disable')
    expect(plan).toEqual({ ok: true, next: { ...stored, enabled: false } })
  })
  it('a plain save of a stale draft cannot switch follow-ups on', () => {
    const plan = planSettingsSave({ ...BASE_SETTINGS, enabled: false }, { ...BASE_SETTINGS, enabled: true, min_gap_minutes: 90 }, 'save')
    expect(plan.ok && plan.next.enabled).toBe(false)
  })
  it('a plain save keeps an already-enabled state and refuses invalid drafts', () => {
    expect(planSettingsSave(stored, { ...stored, min_gap_minutes: 90 }, 'save').ok).toBe(true)
    expect(planSettingsSave(stored, bad, 'save').ok).toBe(false)
  })
})

describe('QA-014 #2 boolean rpc results', () => {
  it('only true is a success', () => {
    expect(rpcOutcome({ data: true, error: null })).toBe('ok')
    expect(rpcOutcome({ data: false, error: null })).toBe('stale')
    expect(rpcOutcome({ data: null, error: null })).toBe('stale')
    expect(rpcOutcome({ error: null })).toBe('stale')
    expect(rpcOutcome({ data: 'true', error: null })).toBe('stale')
  })
  it('an error wins over data', () => {
    expect(rpcOutcome({ data: true, error: { message: 'x' } })).toBe('error')
    expect(rpcOutcome({ data: false, error: { message: 'x' } })).toBe('error')
  })
})

describe('QA-014 #4 current quota period', () => {
  const rows = [{ period_start: '2026-12-01', id: 'dec' }, { period_start: '2026-11-01', id: 'nov' }]
  it('uses the month in the account time zone, not the UTC or latest one', () => {
    // 31 Dec 23:30 UTC is already 1 Jan in a zone far ahead of UTC.
    const edge = new Date('2026-12-31T23:30:00Z')
    expect(currentQuotaPeriod(edge, 'UTC')).toBe('2026-12-01')
    expect(currentQuotaPeriod(edge, 'Pacific/Kiritimati')).toBe('2027-01-01')
    expect(currentQuotaPeriod(new Date('2026-12-01T00:30:00Z'), 'America/Los_Angeles')).toBe('2026-11-01')
  })
  it('shows the current month only', () => {
    expect(selectCurrentQuota(rows, new Date('2026-12-17T10:00:00Z'), 'UTC').map((r) => r.id)).toEqual(['dec'])
  })
  it('never presents previous-month evidence as current', () => {
    expect(selectCurrentQuota(rows, new Date('2027-01-02T10:00:00Z'), 'UTC')).toEqual([])
    expect(selectCurrentQuota(rows, new Date('2026-12-01T00:30:00Z'), 'America/Los_Angeles').map((r) => r.id)).toEqual(['nov'])
  })
  it('an unusable zone yields no rows rather than a guess', () => {
    expect(currentQuotaPeriod(new Date(), 'Nope/Zone')).toBeNull()
    expect(selectCurrentQuota(rows, new Date('2026-12-17T10:00:00Z'), 'Nope/Zone')).toEqual([])
  })
})

describe('QA-015 #1 stale-tab reactivation (persistence payloads)', () => {
  const ACC = 'acc-1'
  type Row = Record<string, unknown>
  // Column-level semantics of the two Supabase calls the page makes: upsert (ON CONFLICT DO UPDATE of the
  // payload columns only, a new row takes column defaults) and update (payload columns of the row).
  const apply = (row: Row | null, w: ReturnType<typeof settingsWrite>): Row | null => {
    if (w.op === 'update') return row ? { ...row, ...w.payload } : row
    return row ? { ...row, ...w.payload } : { ...BASE_SETTINGS, ...w.payload }
  }

  it('Tab A (loaded enabled=true) saves an unrelated setting after Tab B disabled: stays disabled', () => {
    let db: Row | null = { ...BASE_SETTINGS, account_id: ACC, enabled: true }
    const tabA = { ...(db as typeof BASE_SETTINGS), enabled: true }            // stale copy
    db = apply(db, settingsWrite('disable', tabA, ACC))                          // Tab B turns off
    const draftA = { ...tabA, min_gap_minutes: 90 }
    const plan = planSettingsSave(tabA, draftA, 'save')
    expect(plan.ok).toBe(true)
    if (plan.ok) db = apply(db, settingsWrite('save', plan.next, ACC))
    expect(db).toMatchObject({ enabled: false, min_gap_minutes: 90 })
  })
  it('an ordinary save payload has no enabled key and none of the reconciliation safety fields', () => {
    const w = settingsWrite('save', { ...BASE_SETTINGS, enabled: true }, ACC)
    expect(w.op).toBe('upsert')
    expect(Object.keys(w.payload).sort()).toEqual(['account_id', ...EDITABLE_SETTING_KEYS].sort())
    expect(w.payload).not.toHaveProperty('enabled')
    expect(w.payload).not.toHaveProperty('quota_requires_reconciliation')
    expect(w.payload).not.toHaveProperty('quota_max_reconcile_age_hours')
  })
  it('disable writes exactly { enabled: false } as an update, whatever the draft holds', () => {
    const w = settingsWrite('disable', { ...BASE_SETTINGS, enabled: true, window_cutoff_minutes: 5000 }, ACC)
    expect(w).toEqual({ op: 'update', payload: { enabled: false } })
  })
  it('only an explicit enable writes enabled=true', () => {
    expect(settingsWrite('enable', BASE_SETTINGS, ACC).payload).toMatchObject({ enabled: true, account_id: ACC })
  })
  it('first-row creation by a plain save leaves follow-ups off; enable on no row creates it on', () => {
    expect(apply(null, settingsWrite('save', { ...BASE_SETTINGS, enabled: true }, ACC))).toMatchObject({ enabled: false })
    expect(apply(null, settingsWrite('enable', BASE_SETTINGS, ACC))).toMatchObject({ enabled: true })
    expect(apply(null, settingsWrite('disable', BASE_SETTINGS, ACC))).toBeNull() // nothing to turn off, nothing created
  })
  it('a save does not overwrite safety fields changed elsewhere', () => {
    let db: Row | null = { ...BASE_SETTINGS, quota_max_reconcile_age_hours: 12 }
    db = apply(db, settingsWrite('save', { ...BASE_SETTINGS }, ACC))
    expect(db).toMatchObject({ quota_max_reconcile_age_hours: 12 })
  })
})

describe('QA-015 #2 month rollover on an open page', () => {
  const rows = [{ period_start: '2026-12-01', id: 'dec', free_limit: 1000, confirmed_free: 0, reserved: 0, meta_reported_free: 10, reconciled_at: '2026-12-31T23:00:00Z' }]
  it('the same loaded rows stop counting as current once the clock crosses the month boundary', () => {
    expect(selectCurrentQuota(rows, new Date('2026-12-31T23:59:00Z'), 'UTC').map((r) => r.id)).toEqual(['dec'])
    expect(selectCurrentQuota(rows, new Date('2027-01-01T00:00:30Z'), 'UTC')).toEqual([])
  })
  it('the boundary follows the account time zone, not the browser or UTC', () => {
    const tz = 'Asia/Tokyo' // UTC+9, no DST: 15:30Z on 31 Dec is already 1 Jan
    expect(selectCurrentQuota(rows, new Date('2026-12-31T14:30:00Z'), tz).map((r) => r.id)).toEqual(['dec'])
    expect(selectCurrentQuota(rows, new Date('2026-12-31T15:30:00Z'), tz)).toEqual([])
  })
  it('after rollover with no new row the quota state is uncertain, never last month as valid', () => {
    const shown = selectCurrentQuota(rows, new Date('2027-01-01T00:10:00Z'), 'UTC')
    const st = quotaState(shown[0] ?? null, { quota_requires_reconciliation: true, quota_max_reconcile_age_hours: 36, quota_safety_margin: 50 }, new Date('2027-01-01T00:10:00Z'))
    expect(st.state).toBe('uncertain')
  })
})

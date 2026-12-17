import { describe, expect, it } from 'vitest'
import {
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

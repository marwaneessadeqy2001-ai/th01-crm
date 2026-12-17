import { describe, expect, it, vi } from 'vitest'
import { MetaApiError } from '@/lib/whatsapp/meta-api'
import { OutboundBlockedError } from '@/lib/whatsapp/outbound-guard'
import type { ClaimedJob } from './core'
import { runFollowups, type PreparedSend, type RunnerDeps } from './runner'

const job = (over: Partial<ClaimedJob> = {}): ClaimedJob => ({
  job_id: 'j1', account_id: 'a1', deal_id: 'd1', contact_id: 'c1', conversation_id: 'v1',
  phone_number_id: 'p1', cost_class: 'free', deadline_at: '2030-01-01T00:00:00Z', attempt: 1,
  actions: [{ type: 'send_message', text: 'Bonjour {{contact.first_name}}' }], ...over,
})

function setup(opts: {
  jobs?: ClaimedJob[][]
  begin?: boolean | (() => boolean)
  execute?: () => Promise<string>
  persist?: () => Promise<void>
  replay?: () => Promise<void>
  recordFails?: boolean
  prepare?: () => Promise<void>
  values?: Record<string, string | null>
  killSwitch?: boolean
  tag?: boolean
} = {}) {
  const events: string[] = []
  const rpcCalls: { fn: string; args: Record<string, unknown> }[] = []
  const batches = [...(opts.jobs ?? [[job()]])]
  const db = {
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args })
      events.push(fn)
      if (fn === 'followup_claim_due') return { data: batches.shift() ?? [], error: null }
      if (fn === 'followup_record_result' && opts.recordFails) return { data: null, error: { message: 'db blip' } }
      if (fn === 'followup_begin_send') {
        const b = typeof opts.begin === 'function' ? opts.begin() : opts.begin ?? true
        return { data: b, error: null }
      }
      return { data: null, error: null }
    }),
    from: vi.fn((table: string) => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'delete']) q[m] = () => q
      q.maybeSingle = async () => ({ data: opts.tag === false ? null : { id: 't1' }, error: null })
      q.upsert = async () => { events.push(`upsert:${table}`); return { error: null } }
      return q
    }),
  }
  const execute = vi.fn(opts.execute ?? (async () => 'wamid.1'))
  const persist = vi.fn(async (wamid: string) => { void wamid; await (opts.persist ?? (async () => {}))() })
  const replay = vi.fn(async (wamid: string) => { void wamid; await (opts.replay ?? (async () => {}))() })
  const prepared: PreparedSend = {
    execute: async () => { events.push('execute'); return execute() },
    persist: async (w) => { events.push('persist'); return persist(w) },
    replay: async (w) => { events.push('replay'); return replay(w) },
  }
  const deps: RunnerDeps = {
    db: db as never,
    loadRenderValues: async () => opts.values ?? { 'contact.first_name': 'Sara' },
    prepareSend: async () => { await opts.prepare?.(); return prepared },
    killSwitchOn: () => opts.killSwitch ?? false,
    sendTimeoutMs: 40,
    log: () => {},
  }
  const record = () => rpcCalls.find((c) => c.fn === 'followup_record_result')?.args
  return { deps, events, rpcCalls, execute, persist, replay, record }
}

describe('runFollowups', () => {
  it('sends once, in order: begin_send, guarded send, record (links the job), persist, replay', async () => {
    const t = setup()
    const s = await runFollowups(t.deps)
    expect(s).toMatchObject({ claimed: 1, sent: 1, errors: [] })
    expect(t.events).toEqual(['followup_settle', 'followup_claim_due', 'followup_begin_send', 'execute', 'followup_record_result', 'persist', 'replay'])
    expect(t.record()).toMatchObject({ p_job: 'j1', p_outcome: 'accepted', p_wamid: 'wamid.1' })
    expect(t.persist).toHaveBeenCalledWith('wamid.1')
    expect(t.replay).toHaveBeenCalledWith('wamid.1')
  })

  it('kill switch: settles, claims nothing, sends nothing', async () => {
    const t = setup({ killSwitch: true })
    const s = await runFollowups(t.deps)
    expect(s.skipped).toBe('kill_switch')
    expect(t.events).toEqual(['followup_settle'])
  })

  it('begin_send refusal (takeover, reply, window) means no send and no result call', async () => {
    const t = setup({ begin: false })
    const s = await runFollowups(t.deps)
    expect(s.notStarted).toBe(1)
    expect(t.execute).not.toHaveBeenCalled()
    expect(t.record()).toBeUndefined()
  })

  it.each([
    ['network error', () => Promise.reject(new TypeError('fetch failed')), 'acceptance_unknown'],
    ['HTTP 500', () => Promise.reject(new MetaApiError('boom', { httpStatus: 500 })), 'acceptance_unknown'],
    ['no answer in time', () => new Promise<string>(() => {}), 'timeout'],
    ['2xx without a message id', async () => '', 'no_message_id'],
  ])('%s: unknown outcome, attempted exactly once, nothing persisted', async (_n, execute, reason) => {
    const t = setup({ execute })
    const s = await runFollowups(t.deps)
    expect(s.unknown).toBe(1)
    expect(t.record()).toMatchObject({ p_outcome: 'unknown', p_reason: reason, p_wamid: null })
    expect(t.execute).toHaveBeenCalledTimes(1)
    expect(t.persist).not.toHaveBeenCalled()
    expect(t.replay).not.toHaveBeenCalled()
  })

  it('definite Meta refusal is rejected with its code; guard refusal is blocked', async () => {
    const a = setup({ execute: () => Promise.reject(new MetaApiError('x', { httpStatus: 400, code: 131047 })) })
    await runFollowups(a.deps)
    expect(a.record()).toMatchObject({ p_outcome: 'rejected', p_error_code: 131047 })
    const b = setup({ execute: () => Promise.reject(new OutboundBlockedError('bot_paused')) })
    await runFollowups(b.deps)
    expect(b.record()).toMatchObject({ p_outcome: 'blocked', p_reason: 'bot_paused' })
  })

  it('the job is linked before the message row exists, so an early delivery webhook always finds it (QA-007)', async () => {
    const t = setup()
    await runFollowups(t.deps)
    const linked = t.events.indexOf('followup_record_result')
    expect(linked).toBeGreaterThan(t.events.indexOf('execute'))
    expect(linked).toBeLessThan(t.events.indexOf('persist'))
    expect(t.events.indexOf('replay')).toBeGreaterThan(t.events.indexOf('persist'))
  })

  it('a storage failure after Meta accepted still records the send, never resends, and skips the replay', async () => {
    const t = setup({ persist: () => Promise.reject(new Error('db down')) })
    const s = await runFollowups(t.deps)
    expect(t.record()).toMatchObject({ p_outcome: 'accepted', p_wamid: 'wamid.1' })
    expect(t.execute).toHaveBeenCalledTimes(1)
    expect(t.persist).toHaveBeenCalledTimes(2)
    expect(t.replay).not.toHaveBeenCalled()
    expect(s.sent).toBe(1)
    expect(s.errors.join()).toContain('persist')
  })

  it('a transient storage failure is retried once and then the parked statuses are replayed', async () => {
    let n = 0
    const t = setup({ persist: async () => { if (n++ === 0) throw new Error('blip') } })
    const s = await runFollowups(t.deps)
    expect(t.persist).toHaveBeenCalledTimes(2)
    expect(t.replay).toHaveBeenCalledTimes(1)
    expect(t.execute).toHaveBeenCalledTimes(1)
    expect(s.errors).toEqual([])
  })

  it('a failing replay is retried, reported, and never repeats the insert or the send', async () => {
    const t = setup({ replay: () => Promise.reject(new Error('status lookup failed')) })
    const s = await runFollowups(t.deps)
    expect(t.replay).toHaveBeenCalledTimes(2)
    expect(t.persist).toHaveBeenCalledTimes(1)
    expect(t.execute).toHaveBeenCalledTimes(1)
    expect(s.sent).toBe(1)
    expect(s.errors.join()).toContain('replay')
  })

  it('if recording fails after Meta accepted, the row is still stored and replayed, and nothing is resent', async () => {
    const t = setup({ recordFails: true })
    const s = await runFollowups(t.deps)
    expect(t.execute).toHaveBeenCalledTimes(1)
    expect(t.persist).toHaveBeenCalledTimes(1)
    expect(t.replay).toHaveBeenCalledTimes(1)
    expect(s.sent).toBe(0)
    expect(s.errors.join()).toContain('followup_record_result')
    // the job stays sending with an attempt: settle() will close it as unknown, never resend
    expect(t.rpcCalls.filter((c) => c.fn === 'followup_begin_send')).toHaveLength(1)
  })

  it('a prepare failure happens before begin_send: nothing attempted, claim left for settle()', async () => {
    const t = setup({ prepare: () => Promise.reject(new Error('config unreadable')) })
    const s = await runFollowups(t.deps)
    expect(s.deferred).toBe(1)
    expect(t.events).not.toContain('followup_begin_send')
    expect(t.record()).toBeUndefined()
  })

  it('an unresolved placeholder is blocked before begin_send', async () => {
    const t = setup({ values: { 'contact.first_name': null } })
    await runFollowups(t.deps)
    expect(t.record()).toMatchObject({ p_outcome: 'blocked', p_reason: 'render_failed' })
    expect(t.events).not.toContain('followup_begin_send')
  })

  it('a job with no message action is closed without sending', async () => {
    const t = setup({ jobs: [[job({ actions: [{ type: 'create_task' }] })]] })
    const s = await runFollowups(t.deps)
    expect(s.noMessage).toBe(1)
    expect(t.record()).toMatchObject({ p_outcome: 'unknown', p_reason: 'no_message_action' })
    expect(t.events).not.toContain('followup_begin_send')
  })

  it('other actions run only after a confirmed send; set_order_stage is reported, not executed', async () => {
    const actions = [
      { type: 'send_message', text: 'Salut' }, { type: 'add_tag', tag_id: 't1' },
      { type: 'create_task', reason: 'call' }, { type: 'set_order_stage', stage: 'interested' },
    ]
    const ok = setup({ jobs: [[job({ actions })]] })
    const s = await runFollowups(ok.deps)
    expect(ok.events).toContain('upsert:contact_tags')
    expect(ok.rpcCalls.find((c) => c.fn === 'followup_action_task')?.args).toMatchObject({ p_role: 'system', p_reason: 'call' })
    expect(s.unsupportedActions).toBe(1)
    const unknown = setup({ jobs: [[job({ actions })]], execute: () => Promise.reject(new TypeError('x')) })
    await runFollowups(unknown.deps)
    expect(unknown.events).not.toContain('upsert:contact_tags')
    expect(unknown.events).not.toContain('followup_action_task')
  })

  it('a failing optional action is counted and does not undo the send', async () => {
    const t = setup({ jobs: [[job({ actions: [{ type: 'send_message', text: 'Hi' }, { type: 'add_tag', tag_id: 'zz' }] })]], tag: false })
    const s = await runFollowups(t.deps)
    expect(s).toMatchObject({ sent: 1, actionErrors: 1 })
  })

  it('one bad job does not stop the others; claims continue while batches are full', async () => {
    const t = setup({ jobs: [[job({ job_id: 'a' }), job({ job_id: 'b' })], []], prepare: undefined })
    let n = 0
    t.deps.batchSize = 2
    const prepare = t.deps.prepareSend
    t.deps.prepareSend = async (j, x) => { if (n++ === 0) throw new Error('first fails'); return prepare(j, x) }
    const s = await runFollowups(t.deps)
    expect(s).toMatchObject({ claimed: 2, deferred: 1, sent: 1 })
    expect(t.events.filter((e) => e === 'followup_claim_due')).toHaveLength(2)
  })

  it('a failing settle or claim is reported, never thrown', async () => {
    const t = setup()
    ;(t.deps.db.rpc as ReturnType<typeof vi.fn>).mockResolvedValue({ data: null, error: { message: 'rpc down' } })
    const s = await runFollowups(t.deps)
    expect(s.errors.length).toBeGreaterThan(0)
    expect(s.claimed).toBe(0)
  })
})

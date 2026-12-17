/* eslint-disable @typescript-eslint/ban-ts-comment */
// @ts-nocheck  (db.mjs is plain JS; this file is dev tooling, not part of the app build)
// DEV-ONLY end-to-end run of the follow-up runner (T-004) against the dev database and a FAKE Meta.
//   npx vitest run --config vitest.followups-e2e.config.ts
//
// Safety:
//  * refuses to run unless the Supabase URL is the dev project and not the production one;
//  * `fetch` is replaced: only the dev Supabase host and graph.facebook.com/<fixture phone id>/messages
//    (answered by the fake) are reachable; anything else throws. No real Meta call is possible;
//  * everything lives in one disposable account (its own user, WhatsApp config, contacts, orders);
//    it is deleted at the end and the run fails if anything is left or any other account changed.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { assertNotProd, connect } from './db.mjs'
import { encrypt } from '@/lib/whatsapp/encryption'
import { productionDeps } from '@/lib/followups/deps'
import { runFollowups, type PreparedSend } from '@/lib/followups/runner'
import { applyMessageStatus, replayPendingMessageStatuses } from '@/lib/whatsapp/message-status-sync'

const realFetch = globalThis.fetch
const PHONE_ID = `E2E-FU-${Date.now()}`
const PREFIX = '21270009'
let seq = 0
const newPhone = () => `${PREFIX}${String(1000 + seq++)}`
const allowed = new Set<string>()
const setAllowlist = () => { process.env.WHATSAPP_OUTBOUND_ALLOWED_RECIPIENTS = [...allowed].join(',') }

// ---- fake Meta ----
type Mode = 'ok' | 'reject' | 'reject_optout' | 'http500' | 'network' | 'hang'
let metaMode: Mode = 'ok'
const metaCalls: { to: string; text: string }[] = []
let wamidSeq = 0
// Lets a test play Meta's webhook at the moment Meta accepts the message (before our row exists).
let metaHook: ((wamid: string) => Promise<void>) | null = null
const supabaseHost = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).hostname
const err = (status: number, code: number, message: string) =>
  new Response(JSON.stringify({ error: { message, code, type: 'OAuthException' } }), { status, headers: { 'content-type': 'application/json' } })
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  if (u.hostname === supabaseHost) return realFetch(input, init)
  if (u.hostname !== 'graph.facebook.com') throw new Error(`E2E: blocked request to ${u.hostname}`)
  const m = u.pathname.match(/\/([^/]+)\/messages$/)
  if (!m || m[1] !== PHONE_ID) throw new Error(`E2E: unexpected Meta call ${u.pathname}`)
  const body = JSON.parse(String(init?.body))
  metaCalls.push({ to: body.to, text: body.text?.body })
  switch (metaMode) {
    case 'ok': {
      const id = `wamid.E2E.${++wamidSeq}.${Date.now()}`
      await metaHook?.(id)
      return new Response(JSON.stringify({ messages: [{ id }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    case 'reject': return err(400, 131047, 'Re-engagement message')
    case 'reject_optout': return err(400, 131050, 'User opted out of marketing messages')
    case 'http500': return err(500, 1, 'Internal error')
    case 'network': throw new TypeError('fetch failed')
    case 'hang': return new Promise(() => {})
  }
}) as typeof fetch

// ---- database helpers (direct SQL, admin) ----
let pg: Awaited<ReturnType<typeof connect>>
const q = async (text: string, p?: unknown[]) => (await pg.query(text, p)).rows
const one = async (text: string, p?: unknown[]) => (await q(text, p))[0]
let A: string, U: string, PROD: string, TAG: string
let userId: string | null = null
let othersBefore = ''
const othersSnapshot = async () => JSON.stringify(await q(
  `select account_id, status, count(*)::int n from followup_jobs where account_id <> $1 group by 1,2 order by 1,2`, [A]))

const run = (over = {}) => runFollowups({ ...productionDeps(), sendTimeoutMs: metaMode === 'hang' ? 400 : 20_000, ...over })
const jobOf = (id: string) => one(`select status, reason, message_id, error_code, quota_reserved, send_attempted_at from followup_jobs where id=$1`, [id])
const taskOf = (id: string) => q(`select reason from followup_tasks where job_id=$1`, [id])

async function arm(opts: { stage?: string; name?: string | null; inboundAgoMin?: number; allow?: boolean } = {}) {
  const { stage = 'preview_sent', name = 'Sara Test', inboundAgoMin = 60, allow = true } = opts
  const phone = newPhone()
  if (allow) { allowed.add(phone); setAllowlist() }
  const contact = (await one(`insert into contacts (user_id, account_id, phone, name) values ($1,$2,$3,$4) returning id`, [U, A, phone, name])).id
  const conv = (await one(`insert into conversations (user_id, account_id, contact_id, last_inbound_at) values ($1,$2,$3, now() - make_interval(mins => $4)) returning id`, [U, A, contact, inboundAgoMin])).id
  await one(`select order_write($1,$2,$3,$4,'flow',null,$5)`, [A, contact, PROD, stage, conv])
  const deal = (await one(`select id from deals where contact_id=$1`, [contact])).id
  const jobs = await q(`select id from followup_jobs where deal_id=$1 order by created_at`, [deal])
  return { phone, contact, conv, deal, jobs: jobs.map((j) => j.id), job: jobs[0]?.id as string }
}
const makeDue = (...ids: string[]) => q(`update followup_jobs set run_at = now() - interval '1 second' where id = any($1)`, [ids])

beforeAll(async () => {
  assertNotProd()
  const prodRef = new URL((await import('node:fs')).readFileSync('.env.production.backup', 'utf8').match(/NEXT_PUBLIC_SUPABASE_URL=(.*)/)[1].trim().replace(/["']/g, '')).hostname
  if (supabaseHost === prodRef) throw new Error('REFUSING: Supabase URL is production')
  pg = await connect()
  // Isolation: no other account may have follow-up work the runner could pick up.
  const stray = await one(`select count(*)::int n from followup_jobs where status in ('scheduled','sending')`)
  if (stray.n) throw new Error('Dev has live follow-up jobs; the E2E refuses to run the runner over them')

  userId = (await one(`insert into auth.users (id, email) values (gen_random_uuid(), $1) returning id`, [`e2e-fu-${Date.now()}@example.invalid`])).id
  U = userId
  A = (await one(`select id from accounts where owner_user_id=$1`, [U])).id
  await q(`insert into whatsapp_config (user_id, account_id, phone_number_id, access_token, status) values ($1,$2,$3,$4,'connected')`, [U, A, PHONE_ID, encrypt('e2e-fake-token')])
  PROD = (await one(`insert into products (account_id, code, name, price) values ($1,'e2e','Pack E2E',70) returning id`, [A])).id
  TAG = (await one(`insert into tags (user_id, account_id, name) values ($1,$2,'e2e-followed') returning id`, [U, A])).id
  await q(`select followup_ensure_defaults($1)`, [A])
  await q(`update followup_settings set enabled=true, quota_requires_reconciliation=false, min_gap_minutes=0, timezone='UTC' where account_id=$1`, [A])
  await q(`update followup_rules set is_active=false where account_id=$1`, [A])
  const text = JSON.stringify([{ type: 'send_message', text: 'Bonjour {{contact.first_name}}, {{product.name}} ?' }, { type: 'add_tag', tag_id: TAG }])
  await q(`insert into followup_rules (account_id,name,trigger_stage,delay_seconds,actions,is_active) values ($1,'e2e preview','preview_sent',60,$2,true), ($1,'e2e payment','payment_info_sent',60,$2,true)`, [A, text])
  othersBefore = await othersSnapshot()
})

afterAll(async () => {
  globalThis.fetch = realFetch
  const problems: string[] = []
  try {
    if (A) {
      await q(`delete from accounts where id=$1`, [A])
      await q(`delete from messaging_quota where phone_number_id=$1`, [PHONE_ID])
    }
    if (userId) await q(`delete from auth.users where id=$1`, [userId])
    const left = await one(`select
      (select count(*) from accounts where id=$1)::int accounts, (select count(*) from auth.users where id=$2)::int users,
      (select count(*) from whatsapp_config where phone_number_id=$3)::int config,
      (select count(*) from contacts where account_id=$1)::int contacts, (select count(*) from followup_jobs where account_id=$1)::int jobs,
      (select count(*) from messages where conversation_id in (select id from conversations where account_id=$1))::int messages,
      (select count(*) from messaging_quota where phone_number_id=$3)::int quota,
      (select count(*) from outbound_audit where phone_number_id=$3)::int audit`, [A, userId, PHONE_ID])
    for (const [k, v] of Object.entries(left)) if (v) problems.push(`${k}: ${v} left`)
    if (othersBefore !== (await othersSnapshot().catch(() => 'x'))) problems.push('another account\'s follow-up jobs changed')
  } catch (e) {
    problems.push(`cleanup failed: ${e.message}`)
  } finally {
    await pg?.end()
  }
  if (problems.length) throw new Error('E2E cleanup check failed: ' + problems.join('; '))
})

describe('follow-up runner, fake Meta, dev database', () => {
  // A failed test must not leave due jobs for the next one to send.
  beforeEach(async () => {
    await q(`update followup_jobs set status='cancelled', reason='e2e_reset' where account_id=$1 and status in ('scheduled','sending')`, [A])
    metaMode = 'ok'; metaCalls.length = 0; metaHook = null
  })

  it('sends once, persists, tags, and 078/079 track delivery and quota', async () => {
    metaMode = 'ok'; metaCalls.length = 0
    const j = await arm(); await makeDue(j.job)
    const s = await run()
    expect(s).toMatchObject({ claimed: 1, sent: 1, errors: [] })
    expect(metaCalls).toEqual([{ to: j.phone, text: 'Bonjour Sara, Pack E2E ?' }])
    const job = await jobOf(j.job)
    expect(job).toMatchObject({ status: 'sent', quota_reserved: true })
    const msg = await one(`select sender_type, status, content_text from messages where message_id=$1`, [job.message_id])
    expect(msg).toMatchObject({ sender_type: 'bot', status: 'sent', content_text: 'Bonjour Sara, Pack E2E ?' })
    expect((await q(`select 1 from contact_tags where contact_id=$1 and tag_id=$2`, [j.contact, TAG])).length).toBe(1)
    expect(await one(`select decision, origin from outbound_audit where phone_number_id=$1 and recipient=$2`, [PHONE_ID, j.phone])).toMatchObject({ decision: 'sent', origin: 'automation' })
    // never again
    expect(await one(`select followup_begin_send($1) ok`, [j.job])).toMatchObject({ ok: false })
    expect((await run()).claimed).toBe(0)
    expect(metaCalls).toHaveLength(1)
    // Meta's delivery webhook with free-tier pricing: 078 closes the job, 079 counts it once
    await q(`update messages set status='delivered', pricing_subtype='free_tier', pricing_type='free_customer_service' where message_id=$1`, [job.message_id])
    expect(await jobOf(j.job)).toMatchObject({ status: 'delivered', quota_reserved: false })
    const quota = await one(`select confirmed_free, reserved from messaging_quota where phone_number_id=$1 and period_start = followup__period($2, now())`, [PHONE_ID, A])
    expect(quota).toMatchObject({ confirmed_free: 1, reserved: 0 })
  })

  it('two runners at once: every due job is sent exactly once', async () => {
    metaMode = 'ok'; metaCalls.length = 0
    const jobs = []
    for (let i = 0; i < 4; i++) jobs.push(await arm({ name: `Par ${i}` }))
    await makeDue(...jobs.map((x) => x.job))
    const [a, b] = await Promise.all([run({ batchSize: 2 }), run({ batchSize: 2 })])
    expect(a.errors.concat(b.errors)).toEqual([])
    expect(a.sent + b.sent).toBe(4)
    expect(metaCalls).toHaveLength(4)
    expect(new Set(metaCalls.map((c) => c.to)).size).toBe(4)
    for (const x of jobs) expect((await jobOf(x.job)).status).toBe('sent')
  })

  describe('ambiguous or failed sends are never repeated', () => {
    it.each([['hang', 'timeout'], ['network', 'acceptance_unknown'], ['http500', 'acceptance_unknown']] as const)('%s: unknown outcome, task, quota kept, no resend', async (mode, reason) => {
      metaMode = mode; metaCalls.length = 0
      const j = await arm(); await makeDue(j.job)
      expect(await run()).toMatchObject({ unknown: 1, sent: 0 })
      expect(await jobOf(j.job)).toMatchObject({ status: 'unknown_outcome', reason, quota_reserved: true })
      expect(await taskOf(j.job)).toEqual([{ reason: 'verify_delivery' }])
      metaMode = 'ok'
      await q(`update followup_jobs set run_at = now() - interval '1 second' where id=$1`, [j.job])
      await run(); await run()
      expect(metaCalls).toHaveLength(1)
      expect((await jobOf(j.job)).status).toBe('unknown_outcome')
      // a late "ignored" result from anywhere cannot revive it
      expect(await one(`select followup_record_result($1,'accepted','wamid.late') r`, [j.job])).toMatchObject({ r: 'ignored' })
    })

    it('a definite Meta refusal fails the job, frees the quota and makes a task; no retry', async () => {
      metaMode = 'reject'; metaCalls.length = 0
      const j = await arm(); await makeDue(j.job)
      expect(await run()).toMatchObject({ rejected: 1 })
      expect(await jobOf(j.job)).toMatchObject({ status: 'failed', error_code: 131047, quota_reserved: false })
      expect((await taskOf(j.job)).length).toBe(1)
      await run()
      expect(metaCalls).toHaveLength(1)
    })

    it('Meta says the customer opted out of marketing (131050): follow-ups stop for that contact', async () => {
      metaMode = 'reject_optout'
      const j = await arm(); await makeDue(j.job)
      await run()
      expect(await one(`select count(*)::int n from contact_followup_optouts where contact_id=$1 and cleared_at is null`, [j.contact])).toMatchObject({ n: 1 })
    })
  })

  describe('claims that never completed', () => {
    it('claimed, never attempted, 11 min old: requeued and sent once', async () => {
      metaMode = 'ok'; metaCalls.length = 0
      const j = await arm()
      await q(`update followup_jobs set status='sending', run_at = now() - interval '12 minutes', claimed_at = now() - interval '11 minutes', cost_class='free' where id=$1`, [j.job])
      await run()
      expect(metaCalls).toHaveLength(1)
      expect((await jobOf(j.job)).status).toBe('sent')
    })
    it('attempted, never answered, 11 min old: unknown outcome, never sent again', async () => {
      metaMode = 'ok'; metaCalls.length = 0
      const j = await arm()
      await q(`update followup_jobs set status='sending', claimed_at = now() - interval '12 minutes', send_attempted_at = now() - interval '11 minutes', cost_class='free', quota_reserved=false where id=$1`, [j.job])
      await run()
      expect(await jobOf(j.job)).toMatchObject({ status: 'unknown_outcome', reason: 'no_answer_from_meta' })
      expect(metaCalls).toHaveLength(0)
    })
  })

  describe('cancellation and eligibility (database rules, exercised through the runner)', () => {
    const noSend = async (j, status: string, reason: string, task = false) => {
      metaMode = 'ok'; metaCalls.length = 0
      const s = await run()
      expect(metaCalls).toHaveLength(0)
      expect(await jobOf(j.job)).toMatchObject({ status, reason })
      expect((await taskOf(j.job)).length).toBe(task ? 1 : 0)
      return s
    }

    it('human takeover cancels it', async () => {
      const j = await arm(); await makeDue(j.job)
      await q(`update conversations set bot_paused_until = now() + interval '1 hour' where id=$1`, [j.conv])
      await noSend(j, 'cancelled', 'human_takeover')
    })
    it('a customer reply cancels it', async () => {
      const j = await arm(); await makeDue(j.job)
      await q(`insert into messages (conversation_id, sender_type, content_type, content_text) values ($1,'customer','text','ok')`, [j.conv])
      await noSend(j, 'cancelled', 'customer_replied')
    })
    it.each([['proof_received', 'system', 'order_proof_received'], ['paid', 'user', 'order_paid'], ['cancelled', 'user', 'order_cancelled']])('payment confirmation (%s): the reminder is cancelled', async (stage, actor) => {
      const j = await arm({ stage: 'payment_info_sent' }); await makeDue(j.job)
      await one(`select order_write($1,$2,$3,$4,$5,$6,$7,null,null,'{}'::jsonb,null,$8)`, [A, j.contact, PROD, stage, actor, actor === 'user' ? U : null, j.conv, j.deal])
      const row = await jobOf(j.job)
      expect(row.status).toBe('cancelled')
      expect(row.reason).toMatch(/^order_/)
      await noSend(j, 'cancelled', row.reason)
    })
    it('a possible payment receipt (file received) cancels the reminder', async () => {
      const j = await arm({ stage: 'payment_info_sent' }); await makeDue(j.job)
      await q(`update deals set last_file_at = now() where id=$1`, [j.deal])
      await noSend(j, 'cancelled', 'receipt_candidate')
    })
    it('contact opted out: cancelled', async () => {
      const j = await arm(); await makeDue(j.job)
      await q(`select followup_opt_out_set($1,$2,'e2e')`, [A, j.contact])
      const row = await jobOf(j.job)
      expect(['cancelled']).toContain(row.status)
      await noSend(j, 'cancelled', row.reason)
    })
    it('follow-ups switched off for the account: cancelled', async () => {
      const j = await arm(); await makeDue(j.job)
      await q(`update followup_settings set enabled=false where account_id=$1`, [A])
      try { await noSend(j, 'cancelled', 'followups_disabled') } finally { await q(`update followup_settings set enabled=true where account_id=$1`, [A]) }
    })
    it('23 h rule: not even planned for a customer silent for 23.5 h; closed at claim time when the window runs out; 22 h still sends', async () => {
      const stale = await arm({ inboundAgoMin: 23 * 60 + 30 })
      expect(await jobOf(stale.job)).toMatchObject({ status: 'skipped', reason: 'outside_window' })
      const late = await arm({ inboundAgoMin: 60 }); await makeDue(late.job)
      await q(`update conversations set last_inbound_at = now() - interval '23 hours 30 minutes' where id=$1`, [late.conv])
      await noSend(late, 'skipped', 'window_closed', true)
      const ok = await arm({ inboundAgoMin: 22 * 60 }); await makeDue(ok.job)
      await run()
      expect(metaCalls).toHaveLength(1)
      expect((await jobOf(ok.job)).status).toBe('sent')
    })
    it('at most 2 follow-ups per order: planning never arms a third, and a lowered limit is enforced at claim time', async () => {
      await q(`insert into followup_rules (account_id,name,trigger_stage,delay_seconds,actions,is_active) select $1,'cap '||g,'interested',60,$2,true from generate_series(1,3) g`, [A, JSON.stringify([{ type: 'send_message', text: 'Cap test' }])])
      const j = await arm({ stage: 'interested' })
      expect(j.jobs.length).toBeLessThanOrEqual(2)
      await q(`update followup_settings set max_followups_per_order=1 where account_id=$1`, [A])
      try {
        await makeDue(...j.jobs)
        await run()
        const rows = await Promise.all(j.jobs.map(jobOf))
        expect(rows.filter((r) => r.status === 'sent')).toHaveLength(1)
        expect(rows.filter((r) => r.reason === 'cap_reached')).toHaveLength(j.jobs.length - 1)
        expect(metaCalls).toHaveLength(1)
      } finally {
        await q(`update followup_settings set max_followups_per_order=2 where account_id=$1`, [A])
        await q(`update followup_rules set is_active=false where account_id=$1 and trigger_stage='interested'`, [A])
      }
    })
    it('quota exhausted for the month: blocked with a task, nothing sent', async () => {
      const j = await arm(); await makeDue(j.job)
      await q(`insert into messaging_quota (phone_number_id, period_start, account_id) values ($1, followup__period($2, now()), $2) on conflict do nothing`, [PHONE_ID, A])
      const before = await one(`select confirmed_free from messaging_quota where phone_number_id=$1 and period_start = followup__period($2, now())`, [PHONE_ID, A])
      await q(`update messaging_quota set confirmed_free = free_limit where phone_number_id=$1 and period_start = followup__period($2, now())`, [PHONE_ID, A])
      try { await noSend(j, 'blocked', 'quota_exhausted', true) }
      finally { await q(`update messaging_quota set confirmed_free=$3 where phone_number_id=$1 and period_start = followup__period($2, now())`, [PHONE_ID, A, before.confirmed_free]) }
    })
    it('quota unknown (never reconciled with Meta): blocked; a confirmed free entry point window needs no quota', async () => {
      await q(`update followup_settings set quota_requires_reconciliation=true where account_id=$1`, [A])
      try {
        const j = await arm(); await makeDue(j.job)
        await noSend(j, 'blocked', 'quota_uncertain', true)
        metaCalls.length = 0
        const k = await arm(); await makeDue(k.job)
        await q(`insert into ctwa_windows (account_id, contact_id, status, inbound_at, confirmed_at, expires_at) values ($1,$2,'confirmed',now(),now(), now() + interval '12 hours')`, [A, k.contact])
        await run()
        expect(metaCalls).toHaveLength(1)
        expect(await jobOf(k.job)).toMatchObject({ status: 'sent', quota_reserved: false })
      } finally { await q(`update followup_settings set quota_requires_reconciliation=false where account_id=$1`, [A]) }
    })
    it('an unresolved placeholder (contact without a name) is blocked, nothing sent', async () => {
      const j = await arm({ name: null }); await makeDue(j.job)
      await noSend(j, 'blocked', 'render_failed')
    })
  })

  describe('outbound guard and kill switch are honoured', () => {
    it('kill switch ON: nothing is claimed or sent, jobs wait', async () => {
      metaMode = 'ok'; metaCalls.length = 0
      const j = await arm(); await makeDue(j.job)
      process.env.WHATSAPP_OUTBOUND_KILL_SWITCH = 'on'
      try {
        expect(await run()).toMatchObject({ skipped: 'kill_switch', claimed: 0 })
        expect(metaCalls).toHaveLength(0)
        expect((await jobOf(j.job)).status).toBe('scheduled')
      } finally { delete process.env.WHATSAPP_OUTBOUND_KILL_SWITCH }
      await run()
      expect((await jobOf(j.job)).status).toBe('sent')
    })
    it('shadow mode: the guard blocks the send', async () => {
      metaCalls.length = 0
      const j = await arm(); await makeDue(j.job)
      await q(`update whatsapp_config set outbound_mode='shadow' where phone_number_id=$1`, [PHONE_ID])
      const list = process.env.WHATSAPP_OUTBOUND_ALLOWED_RECIPIENTS
      delete process.env.WHATSAPP_OUTBOUND_ALLOWED_RECIPIENTS // the allowlisted lane deliberately bypasses shadow mode
      try {
        expect(await run()).toMatchObject({ blocked: 1, sent: 0 })
        expect(await jobOf(j.job)).toMatchObject({ status: 'blocked', reason: 'shadow_mode' })
        expect(metaCalls).toHaveLength(0)
      } finally {
        process.env.WHATSAPP_OUTBOUND_ALLOWED_RECIPIENTS = list
        await q(`update whatsapp_config set outbound_mode='live' where phone_number_id=$1`, [PHONE_ID])
      }
    })
    it('recipient not on the allowlist: blocked, and audited', async () => {
      metaCalls.length = 0
      const j = await arm({ allow: false }); await makeDue(j.job)
      expect(await run()).toMatchObject({ blocked: 1, sent: 0 })
      expect(await jobOf(j.job)).toMatchObject({ status: 'blocked', reason: 'recipient_not_allowed' })
      expect(metaCalls).toHaveLength(0)
      expect(await one(`select decision, reason from outbound_audit where phone_number_id=$1 and recipient=$2`, [PHONE_ID, j.phone])).toMatchObject({ decision: 'blocked', reason: 'recipient_not_allowed' })
    })
  })

  // QA-007: Meta's delivery webhook can beat any step after the send is accepted.
  describe('early delivery webhooks (QA-007)', () => {
    const FREE = { type: 'free_customer_service', category: 'service', subtype: 'free_tier', model: 'CBP' }
    const webhook = (wamid: string, status: string, failure = null) =>
      applyMessageStatus(productionDeps().db, A, { wamid, status, failure, statusAt: null, pricing: status === 'failed' ? null : FREE })
    const quota = () => one(`select coalesce(confirmed_free,0)::int c, coalesce(reserved,0)::int r from messaging_quota where phone_number_id=$1 and period_start = followup__period($2, now())`, [PHONE_ID, A])
    const runWrapped = (wrap: (p: PreparedSend) => PreparedSend) => {
      const base = productionDeps()
      return runFollowups({ ...base, sendTimeoutMs: 20_000, prepareSend: async (j, t) => wrap(await base.prepareSend(j, t)) })
    }
    const settled = async (job: string) => {
      const row = await jobOf(job)
      return { row, rows: await q(`select status, count(*) over () n from messages where message_id=$1`, [row.message_id]),
        events: (await q(`select event_type from followup_events where job_id=$1 and event_type in ('delivered','read','failed')`, [job])).map((e) => e.event_type),
        parked: (await one(`select count(*)::int n from pending_message_statuses where wamid=$1`, [row.message_id])).n }
    }

    it.each([
      ['while Meta is still answering (before the row exists)', 'send'],
      ['after the job is linked but before the row is stored', 'persist'],
      ['after the row is stored but before the replay', 'replay'],
    ] as const)('delivered %s: job delivered, reservation released, counted once', async (_name, when) => {
      const before = await quota()
      const j = await arm(); await makeDue(j.job)
      if (when === 'send') metaHook = (w) => webhook(w, 'delivered').then(() => {})
      const s = await runWrapped((p) => ({
        ...p,
        persist: async (w) => { if (when === 'persist') await webhook(w, 'delivered'); return p.persist(w) },
        replay: async (w) => { if (when === 'replay') await webhook(w, 'delivered'); return p.replay(w) },
      }))
      expect(s).toMatchObject({ sent: 1, errors: [] })
      const r = await settled(j.job)
      expect(r.row).toMatchObject({ status: 'delivered', quota_reserved: false })
      expect(r.rows).toEqual([{ status: 'delivered', n: '1' }])
      expect(r.events).toEqual(['delivered'])
      expect(r.parked).toBe(0)
      const after = await quota()
      expect(after.c - before.c).toBe(1)
      expect(after.r).toBe(before.r)
      expect(metaCalls).toHaveLength(1)
    })

    it('the same status arriving at two points is applied once: one delivery event, one count', async () => {
      const before = await quota()
      const j = await arm(); await makeDue(j.job)
      metaHook = (w) => webhook(w, 'delivered').then(() => {})
      await runWrapped((p) => ({ ...p, replay: async (w) => { await webhook(w, 'delivered'); return p.replay(w) } }))
      const r = await settled(j.job)
      expect(r.row.status).toBe('delivered')
      expect(r.events).toEqual(['delivered'])
      expect((await quota()).c - before.c).toBe(1)
    })

    it('delivered before the row and read after: ends read, counted once', async () => {
      const before = await quota()
      const j = await arm(); await makeDue(j.job)
      metaHook = (w) => webhook(w, 'delivered').then(() => {})
      await runWrapped((p) => ({ ...p, replay: async (w) => { await p.replay(w); await webhook(w, 'read') } }))
      const r = await settled(j.job)
      expect(r.row).toMatchObject({ status: 'read', quota_reserved: false })
      expect(r.rows[0].status).toBe('read')
      expect((await quota()).c - before.c).toBe(1)
    })

    it('failed before the row exists: the job fails, the reservation is released, nothing is counted', async () => {
      const before = await quota()
      const j = await arm(); await makeDue(j.job)
      metaHook = (w) => webhook(w, 'failed', { code: 131026, title: 'Undeliverable', details: null }).then(() => {})
      await runWrapped((p) => p)
      const r = await settled(j.job)
      expect(r.row).toMatchObject({ status: 'failed', quota_reserved: false })
      expect(r.rows[0].status).toBe('failed')
      expect(r.parked).toBe(0)
      const after = await quota()
      expect(after.c).toBe(before.c)
      expect(after.r).toBe(before.r)
    })

    // QA-008: the replay's database errors come back as { error }, they are not thrown.
    const flakyPendingDb = (failures: number) => {
      const real = productionDeps().db
      let left = failures
      const broken = new Proxy({}, { get: (_t, k) => (k === 'then'
        ? (resolve: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'injected' } }).then(resolve)
        : () => broken) })
      return new Proxy(real, { get(target, prop) {
        if (prop === 'from') return (table: string) => (table === 'pending_message_statuses' && left-- > 0 ? broken : target.from(table))
        const v = target[prop]
        return typeof v === 'function' ? v.bind(target) : v
      } })
    }
    const runWithDb = (db) => runFollowups({ ...productionDeps(db), sendTimeoutMs: 20_000 })

    it('a returned error on the first replay is retried: delivered once, nothing resent or duplicated', async () => {
      const before = await quota()
      const j = await arm(); await makeDue(j.job)
      metaHook = (w) => webhook(w, 'delivered').then(() => {})
      const s = await runWithDb(flakyPendingDb(1))
      expect(s).toMatchObject({ sent: 1, errors: [] })
      const r = await settled(j.job)
      expect(r.row).toMatchObject({ status: 'delivered', quota_reserved: false })
      expect(r.rows).toEqual([{ status: 'delivered', n: '1' }])
      expect(r.events).toEqual(['delivered'])
      expect(r.parked).toBe(0)
      expect((await quota()).c - before.c).toBe(1)
      expect(metaCalls).toHaveLength(1)
    })

    it('a replay that keeps failing is reported, keeps the parked status, never resends, and a later replay completes it once', async () => {
      const before = await quota()
      const j = await arm(); await makeDue(j.job)
      metaHook = (w) => webhook(w, 'delivered').then(() => {})
      const s = await runWithDb(flakyPendingDb(2))
      expect(s).toMatchObject({ sent: 1 })
      expect(s.errors.join()).toContain('replay incomplete: early status lookup')
      let r = await settled(j.job)
      expect(r.row).toMatchObject({ status: 'sent', quota_reserved: true })
      expect(r.parked).toBe(1)
      await makeDue(j.job); await run(); await run()
      expect(metaCalls).toHaveLength(1)

      const wamid = r.row.message_id
      expect((await replayPendingMessageStatuses(productionDeps().db, A, wamid)).failures).toEqual([])
      await replayPendingMessageStatuses(productionDeps().db, A, wamid)
      r = await settled(j.job)
      expect(r.row).toMatchObject({ status: 'delivered', quota_reserved: false })
      expect(r.events).toEqual(['delivered'])
      expect(r.rows).toEqual([{ status: 'delivered', n: '1' }])
      expect((await quota()).c - before.c).toBe(1)
    })

    // QA-009: pricing writes fail while the status write works. The parked pricing must survive.
    const flakyPricingDb = (failures: number) => {
      const real = productionDeps().db
      let left = failures
      const broken = new Proxy({}, { get: (_t, k) => (k === 'then'
        ? (resolve: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'injected' } }).then(resolve)
        : () => broken) })
      return new Proxy(real, { get(target, prop) {
        if (prop === 'from') return (table: string) => {
          const builder = target.from(table)
          if (table !== 'messages') return builder
          return new Proxy(builder, { get(b, p) {
            if (p === 'update') return (patch) => (patch && 'pricing_subtype' in patch && left-- > 0 ? broken : b.update(patch))
            const v = b[p]
            return typeof v === 'function' ? v.bind(b) : v
          } })
        }
        const v = target[prop]
        return typeof v === 'function' ? v.bind(target) : v
      } })
    }

    it('a pricing write that fails once is recovered by the retry: delivered once, the late free-tier delivery counted once', async () => {
      const before = await quota()
      const j = await arm(); await makeDue(j.job)
      metaHook = (w) => webhook(w, 'delivered').then(() => {})
      const s = await runWithDb(flakyPricingDb(2))
      expect(s).toMatchObject({ sent: 1, errors: [] })
      const r = await settled(j.job)
      expect(r.row).toMatchObject({ status: 'delivered', quota_reserved: false })
      expect(r.events).toEqual(['delivered'])
      expect(r.parked).toBe(0)
      expect(await one(`select pricing_subtype from messages where message_id=$1`, [r.row.message_id])).toMatchObject({ pricing_subtype: 'free_tier' })
      expect((await quota()).c - before.c).toBe(1)
      expect(metaCalls).toHaveLength(1)
    })

    it('a pricing write that keeps failing keeps the parked pricing; a later replay restores it; a third is a no-op; counted once', async () => {
      const before = await quota()
      const j = await arm(); await makeDue(j.job)
      metaHook = (w) => webhook(w, 'delivered').then(() => {})
      const s = await runWithDb(flakyPricingDb(3))
      expect(s.errors.join()).toContain('message pricing')
      let r = await settled(j.job)
      expect(r.row).toMatchObject({ status: 'delivered', quota_reserved: false })
      expect(r.parked).toBe(1)
      expect((await quota()).c - before.c).toBe(0)
      const wamid = r.row.message_id
      expect((await replayPendingMessageStatuses(productionDeps().db, A, wamid)).failures).toEqual([])
      expect(await replayPendingMessageStatuses(productionDeps().db, A, wamid)).toEqual({ advanced: [], pending: 0, failures: [] })
      r = await settled(j.job)
      expect(r.parked).toBe(0)
      expect(r.events).toEqual(['delivered'])
      expect((await quota()).c - before.c).toBe(1)
      expect(metaCalls).toHaveLength(1)
    })

    it('a storage failure after Meta accepted: job stays sent and linked, nothing is resent; a lost reply cannot duplicate the row', async () => {
      const j = await arm(); await makeDue(j.job)
      const s = await runWrapped((p) => ({ ...p, persist: () => Promise.reject(new Error('db down')) }))
      expect(s).toMatchObject({ sent: 1 })
      expect(s.errors.join()).toContain('persist')
      const row = await jobOf(j.job)
      expect(row.status).toBe('sent')
      expect((await q(`select 1 from messages where message_id=$1`, [row.message_id])).length).toBe(0)
      await makeDue(j.job); await run(); await run()
      expect(metaCalls).toHaveLength(1)

      const k = await arm(); await makeDue(k.job)
      await runWrapped((p) => ({ ...p, persist: async (w) => { await p.persist(w); await p.persist(w) } }))
      const wamid = (await jobOf(k.job)).message_id
      expect((await q(`select 1 from messages where message_id=$1`, [wamid])).length).toBe(1)
    })
  })

  it('no real network call was possible and no other account was touched', async () => {
    expect(await othersSnapshot()).toBe(othersBefore)
  })
})

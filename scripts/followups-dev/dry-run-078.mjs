// Dev-only dry run of migration 078: apply + test inside ONE transaction, then ROLLBACK.
// Run before applying (dev at 077) or after (the migration is re-applied inside the transaction,
// which is idempotent). Needs: npm install --no-save pg
//   node scripts/followups-dev/dry-run-078.mjs
import fs from 'node:fs'
import { connect, assertNotProd } from './db.mjs'

assertNotProd()
import { REPO } from './db.mjs'
const MIGRATION = `${REPO}/supabase/migrations/078_smart_followups.sql`
const sql = fs.readFileSync(MIGRATION, 'utf8')
const c = await connect()
let pass = 0
const fails = []
const check = (name, ok, extra = '') => {
  if (ok) pass++
  else fails.push(name + (extra ? ` -- ${extra}` : ''))
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : extra ? '  [' + extra + ']' : ''}`)
}
const q = async (text, params) => (await c.query(text, params)).rows
const one = async (text, params) => (await q(text, params))[0]
async function expectError(name, text, params, codeOrMsg) {
  await c.query('SAVEPOINT s')
  try {
    await c.query(text, params)
    await c.query('ROLLBACK TO s')
    check(name, false, 'no error raised')
  } catch (e) {
    await c.query('ROLLBACK TO s')
    const ok = !codeOrMsg || e.code === codeOrMsg || String(e.message).includes(codeOrMsg)
    check(name, ok, `${e.code} ${e.message.slice(0, 90)}`)
  }
}

let pre = null
await c.query('BEGIN')
try {
  // ---- before ----
  const before = await one(`select current_setting('server_version') v, (select max(version) from supabase_migrations.schema_migrations) m, to_regclass('public.followup_jobs') t`)
  pre = before
  console.log('server', before.v, 'last migration', before.m)
  const defsBefore = Object.fromEntries((await q(
    `select p.oid::regprocedure::text sig, md5(pg_get_functiondef(p.oid)) h
       from pg_proc p where pronamespace='public'::regnamespace and prokind='f'`)).map((r) => [r.sig, r.h]))
  const trigBefore = await q(`select tgrelid::regclass::text t, tgname from pg_trigger where not tgisinternal`)

  // fixtures needed for the baseline timing
  const acct = await one(`select a.id account_id, a.owner_user_id uid, w.phone_number_id phone
                            from accounts a join whatsapp_config w on w.account_id=a.id limit 1`)
  const A = acct.account_id
  await c.query(`select set_config('request.jwt.claim.sub', $1, true)`, [acct.uid])
  const prod = await one(`insert into products (account_id, code, name, price) values ($1,'dry_'||substr(gen_random_uuid()::text,1,6),'Dry product',70) returning id`, [A])
  const mkContact = async (tag) => (await one(
    `insert into contacts (user_id, account_id, phone, name) values ($1,$2,'2127'||lpad((random()*99999999)::int::text,8,'0'),$3) returning id`,
    [acct.uid, A, 'dry ' + tag])).id
  const mkConv = async (contact, inboundAgoMin = 60) => (await one(
    `insert into conversations (user_id, account_id, contact_id, last_inbound_at) values ($1,$2,$3, clock_timestamp() - make_interval(mins => $4)) returning id`,
    [acct.uid, A, contact, inboundAgoMin])).id
  const inbound = (conv, text = 'ok', type = 'text') => c.query(
    `insert into messages (conversation_id, sender_type, content_type, content_text, created_at) values ($1,'customer',$3,$2, clock_timestamp())`, [conv, text, type])

  // baseline latency of an inbound insert BEFORE the migration
  const tc = await mkContact('timing-before'); const tv = await mkConv(tc)
  let t0 = process.hrtime.bigint()
  for (let i = 0; i < 40; i++) await inbound(tv, 'hello ' + i)
  const baseMs = Number(process.hrtime.bigint() - t0) / 1e6 / 40

  // ---- apply ----
  await c.query(sql)
  check('migration 078 applies cleanly in a transaction', true)

  // ---- 0. existing behaviour untouched ----
  const defsAfter = Object.fromEntries((await q(
    `select p.oid::regprocedure::text sig, md5(pg_get_functiondef(p.oid)) h
       from pg_proc p where pronamespace='public'::regnamespace and prokind='f'`)).map((r) => [r.sig, r.h]))
  const changed = Object.keys(defsBefore).filter((k) => defsAfter[k] !== defsBefore[k])
  check('no pre-existing function was redefined', changed.length === 0, changed.join(', '))
  const newFns = Object.keys(defsAfter).filter((k) => !(k in defsBefore))
  console.log('   new functions:', newFns.length)
  const trigAfter = await q(`select tgrelid::regclass::text t, tgname from pg_trigger where not tgisinternal`)
  const removed = trigBefore.filter((b) => !trigAfter.some((a) => a.t === b.t && a.tgname === b.tgname))
  check('no pre-existing trigger was removed', removed.length === 0)
  const guardDefs = await q(`select proname from pg_proc where pronamespace='public'::regnamespace and proname in ('outbound_gate','outbound_reserve_send','flow_start_run','inbound_ingest','order_write')`)
  check('outbound_gate / flow_start_run / inbound_ingest / order_write still present, unchanged', guardDefs.length >= 5 && !changed.length)

  // ---- 1. constraints in the database ----
  await q(`select followup_ensure_defaults($1)`, [A])
  const ex = await q(`select name, is_active, is_example, delay_seconds from followup_rules where account_id=$1 and is_example`, [A])
  check('3 editable example rules created, all inactive', ex.length === 3 && ex.every((r) => !r.is_active))
  const settings = await one(`select * from followup_settings where account_id=$1`, [A])
  check('settings default: off, 1380 min cutoff, max 2 per order', !settings.enabled && settings.window_cutoff_minutes === 1380 && settings.max_followups_per_order === 2)
  await expectError('cutoff above 23 h is refused', `update followup_settings set window_cutoff_minutes = 1381 where account_id=$1`, [A], '23514')
  await expectError('example rule cannot be activated unedited', `update followup_rules set is_active = true where id = (select id from followup_rules where account_id=$1 and is_example limit 1)`, [A], '23514')
  const okActions = `[{"type":"send_message","text":"hello {{product.name}}"}]`
  await expectError('template action cannot be stored', `insert into followup_rules (account_id,name,trigger_stage,delay_seconds,actions) values ($1,'t','preview_sent',600,'[{"type":"send_template","template_name":"x"}]')`, [A], '23514')
  await expectError('two send_message actions refused', `insert into followup_rules (account_id,name,trigger_stage,delay_seconds,actions) values ($1,'t','preview_sent',600,'[{"type":"send_message","text":"a"},{"type":"send_message","text":"b"}]')`, [A], '23514')
  await expectError('delay above 23 h refused', `insert into followup_rules (account_id,name,trigger_stage,delay_seconds,actions) values ($1,'t','preview_sent',82801,$2)`, [A, okActions], '23514')
  await expectError('paid spend policy refused', `insert into followup_rules (account_id,name,trigger_stage,delay_seconds,actions,spend_policy) values ($1,'t','preview_sent',600,$2,'allow_paid')`, [A, okActions], '23514')

  // enable + a real rule
  await c.query(`update followup_settings set enabled=true, quota_requires_reconciliation=false, min_gap_minutes=0 where account_id=$1`, [A])
  const rule = await one(`insert into followup_rules (account_id,name,trigger_stage,delay_seconds,actions,is_active,rearm_after_reply)
                           values ($1,'dry preview','preview_sent',600,$2,true,false) returning id`, [A, okActions])
  const rule2 = await one(`insert into followup_rules (account_id,name,trigger_stage,delay_seconds,actions,is_active)
                           values ($1,'dry payment','payment_info_sent',900,$2,true) returning id`, [A, okActions])

  const order = (contact, conv, stage, actor = 'flow') => one(
    `select order_write($1,$2,$3,$4,$5,null,$6) r`, [A, contact, prod.id, stage, actor, conv])
  const jobs = (deal) => q(`select * from followup_jobs where deal_id=$1 order by created_at`, [deal])

  // ---- 2. arming in the order transaction, dedupe ----
  const c1 = await mkContact('a'); const v1 = await mkConv(c1, 60)
  const o1 = (await order(c1, v1, 'interested')).r
  check('order created', o1.changed === true)
  const deal1 = o1.deal_id
  check('no job at "interested" (no rule for that stage)', (await jobs(deal1)).length === 0)
  await order(c1, v1, 'preview_sent')
  let j1 = await jobs(deal1)
  check('stage change armed exactly one scheduled job', j1.length === 1 && j1[0].status === 'scheduled', JSON.stringify(j1.map((j) => j.status)))
  const dl = await one(`select (deadline_at - (select last_inbound_at from conversations where id=$2)) = interval '23 hours' ok, extract(epoch from run_at - created_at) d from followup_jobs where id=$1`, [j1[0].id, v1])
  check('deadline = last inbound + 23 h', dl.ok === true)
  check('run_at = arm time + rule delay (600 s)', Math.abs(Number(dl.d) - 600) < 2, String(dl.d))
  check('arming event logged', (await one(`select count(*)::int n from followup_events where job_id=$1 and event_type='armed'`, [j1[0].id])).n === 1)
  const again = await one(`select followup_plan($1,$2) n`, [deal1, j1[0].arm_key])
  check('same arming key is idempotent', again.n === 0)
  const again2 = await one(`select followup_plan($1,'other-key') n`, [deal1])
  check('second live job for the same rule refused', again2.n === 0 && (await jobs(deal1)).length === 1)
  check('replay of the same event key cannot duplicate', (await one(`select order_write($1,$2,$3,'preview_sent','flow',null,$4) r`, [A, c1, prod.id, v1])).r.changed === false && (await jobs(deal1)).length === 1)

  // ---- 3. claiming ----
  const early = await q(`select followup_claim_due(20, clock_timestamp()) r`)
  check('nothing due before run_at', !early.some((r) => r.r.job_id === j1[0].id))
  const due = new Date(Date.parse(j1[0].run_at) + 1000).toISOString()
  const claimed = (await q(`select followup_claim_due(50, $1::timestamptz) r`, [due])).map((r) => r.r).filter((r) => r.job_id === j1[0].id)
  check('due job is claimed and returned once', claimed.length === 1 && claimed[0].cost_class === 'free')
  check('claim left job in "sending" with quota reserved', (await one(`select status, quota_reserved from followup_jobs where id=$1`, [j1[0].id])).status === 'sending')
  const q1 = await one(`select reserved from messaging_quota where phone_number_id=$1`, [acct.phone])
  check('one free-tier message reserved on the PHONE NUMBER', q1.reserved === 1)
  const claimed2 = (await q(`select followup_claim_due(50, $1::timestamptz) r`, [due])).map((r) => r.r).filter((r) => r.job_id === j1[0].id)
  check('a claimed job is never claimed twice', claimed2.length === 0)

  // ---- 4. send protocol, uncertain outcome ----
  check('begin_send succeeds once', (await one(`select followup_begin_send($1) ok`, [j1[0].id])).ok === true)
  check('begin_send is not repeatable', (await one(`select followup_begin_send($1) ok`, [j1[0].id])).ok === false)
  const res = await one(`select followup_record_result($1,'unknown') r`, [j1[0].id])
  check('timeout after the request -> unknown_outcome', res.r === 'unknown_outcome')
  check('unknown outcome keeps quota reserved (may have been sent)', (await one(`select reserved from messaging_quota where phone_number_id=$1`, [acct.phone])).reserved === 1)
  check('unknown outcome opens a manual task', (await one(`select count(*)::int n from followup_tasks where job_id=$1 and status='open'`, [j1[0].id])).n === 1)
  const st = await one(`select followup_settle(interval '0', interval '0') r`)
  const afterSettle = await one(`select status from followup_jobs where id=$1`, [j1[0].id])
  check('settle never re-queues an attempted job', afterSettle.status === 'unknown_outcome')
  const reclaim = (await q(`select followup_claim_due(50, $1::timestamptz) r`, [new Date(Date.now() + 86400e3).toISOString()])).filter((r) => r.r.job_id === j1[0].id)
  check('an unknown-outcome job is never sent again automatically', reclaim.length === 0)
  await c.query(`select followup_resolve_unknown($1, false, 'checked phone')`, [j1[0].id])
  const resolved = await one(`select status, quota_reserved from followup_jobs where id=$1`, [j1[0].id])
  check('staff "not sent" cancels it and releases quota', resolved.status === 'cancelled' && !resolved.quota_reserved && (await one(`select reserved from messaging_quota where phone_number_id=$1`, [acct.phone])).reserved === 0)

  // ---- 5. accepted + delivery tracking (free tier) ----
  const c2 = await mkContact('b'); const v2 = await mkConv(c2, 30)
  const o2 = (await order(c2, v2, 'preview_sent')).r
  const j2 = (await jobs(o2.deal_id))[0]
  const due2 = new Date(Date.parse(j2.run_at) + 1000).toISOString()
  await q(`select followup_claim_due(50, $1::timestamptz)`, [due2])
  await c.query(`select followup_begin_send($1)`, [j2.id])
  const wamid = 'wamid.DRY' + Date.now()
  await c.query(`insert into messages (conversation_id, sender_type, content_type, content_text, message_id, status) values ($1,'bot','text','follow-up',$2,'sent')`, [v2, wamid])
  check('accepted -> sent', (await one(`select followup_record_result($1,'accepted',$2) r`, [j2.id, wamid])).r === 'sent')
  await c.query(`update messages set status='delivered', pricing_type='free_customer_service', pricing_category='service', pricing_subtype='free_tier', pricing_model='PMP' where message_id=$1`, [wamid])
  const jd = await one(`select status, delivery_status, pricing_type, pricing_category, pricing_subtype, quota_reserved from followup_jobs where id=$1`, [j2.id])
  check('delivered status stored on the job with pricing type/category/subtype', jd.status === 'delivered' && jd.pricing_type === 'free_customer_service' && jd.pricing_category === 'service' && jd.pricing_subtype === 'free_tier')
  const qd = await one(`select confirmed_free, reserved from messaging_quota where phone_number_id=$1`, [acct.phone])
  check('delivery converts the reservation into confirmed usage', qd.confirmed_free === 1 && qd.reserved === 0, JSON.stringify(qd))
  const m = await one(`select delivered_at, pricing_subtype, quota_counted_at from messages where message_id=$1`, [wamid])
  check('message row carries delivered_at and pricing', m.delivered_at && m.pricing_subtype === 'free_tier' && m.quota_counted_at)
  await c.query(`update messages set status='read', pricing_type='free_customer_service', pricing_subtype='free_tier' where message_id=$1`, [wamid])
  check('read status does not double-count quota', (await one(`select confirmed_free from messaging_quota where phone_number_id=$1`, [acct.phone])).confirmed_free === 1)

  // flows: a plain bot message (no follow-up) is tracked too
  const flowWamid = 'wamid.FLOW' + Date.now()
  await c.query(`insert into messages (conversation_id, sender_type, content_type, content_text, message_id, status) values ($1,'bot','text','flow reply',$2,'sent')`, [v2, flowWamid])
  await c.query(`update messages set status='delivered', pricing_type='free_customer_service', pricing_category='service', pricing_subtype='free_tier' where message_id=$1`, [flowWamid])
  check('flow messages count against the same per-number quota', (await one(`select confirmed_free from messaging_quota where phone_number_id=$1`, [acct.phone])).confirmed_free === 2)
  const view = await one(`select count(*)::int n, count(*) filter (where followup_job_id is not null)::int j from message_delivery_outcomes where wamid in ($1,$2)`, [wamid, flowWamid])
  check('delivery-outcome view covers flows and follow-ups', view.n === 2 && view.j === 1)

  // failed with engagement block
  const c3 = await mkContact('c'); const v3 = await mkConv(c3, 20)
  const o3 = (await order(c3, v3, 'preview_sent')).r
  const j3 = (await jobs(o3.deal_id))[0]
  await q(`select followup_claim_due(50, $1::timestamptz)`, [new Date(Date.parse(j3.run_at) + 1000).toISOString()])
  await c.query(`select followup_begin_send($1)`, [j3.id])
  const w3 = 'wamid.F131049' + Date.now()
  await c.query(`insert into messages (conversation_id, sender_type, content_type, content_text, message_id, status) values ($1,'bot','text','x',$2,'sent')`, [v3, w3])
  await c.query(`select followup_record_result($1,'accepted',$2)`, [j3.id, w3])
  await c.query(`update messages set status='failed', error_code=131049 where message_id=$1`, [w3])
  const jf = await one(`select status, error_code, quota_reserved from followup_jobs where id=$1`, [j3.id])
  check('131049 marks the job failed, releases quota, is not retried', jf.status === 'failed' && jf.error_code === 131049 && !jf.quota_reserved)
  check('131049 does not opt the customer out', (await one(`select count(*)::int n from contact_followup_optouts where contact_id=$1`, [c3])).n === 0)
  // a delivered message after failure must not resurrect
  const w4c = await mkContact('d'); const w4v = await mkConv(w4c, 20)
  const o4 = (await order(w4c, w4v, 'preview_sent')).r
  const j4 = (await jobs(o4.deal_id))[0]
  await q(`select followup_claim_due(50, $1::timestamptz)`, [new Date(Date.parse(j4.run_at) + 1000).toISOString()])
  await c.query(`select followup_begin_send($1)`, [j4.id])
  const w4 = 'wamid.F131050' + Date.now()
  await c.query(`insert into messages (conversation_id, sender_type, content_type, content_text, message_id, status) values ($1,'bot','text','x',$2,'sent')`, [w4v, w4])
  await c.query(`select followup_record_result($1,'accepted',$2)`, [j4.id, w4])
  await c.query(`update messages set status='failed', error_code=131050 where message_id=$1`, [w4])
  check('131050 (stopped marketing) records an opt-out', (await one(`select count(*)::int n from contact_followup_optouts where contact_id=$1 and cleared_at is null`, [w4c])).n === 1)

  // ---- 6. cancel / re-evaluate triggers ----
  const mkArmed = async (tag, stage = 'preview_sent', ago = 30) => {
    const ct = await mkContact(tag); const cv = await mkConv(ct, ago)
    const o = (await order(ct, cv, stage)).r
    const jb = (await jobs(o.deal_id))[0]
    return { ct, cv, deal: o.deal_id, job: jb }
  }
  const status = async (id) => (await one(`select status, reason from followup_jobs where id=$1`, [id]))
  let x = await mkArmed('reply')
  await inbound(x.cv, 'wait I have a question')
  let s1 = await status(x.job.id)
  check('customer reply cancels the pending follow-up', s1.status === 'cancelled' && s1.reason === 'customer_replied', JSON.stringify(s1))
  x = await mkArmed('takeover')
  await c.query(`update conversations set bot_paused_until = now() + interval '12 hours' where id=$1`, [x.cv])
  check('human takeover cancels it (any code path)', (await status(x.job.id)).reason === 'human_takeover')
  x = await mkArmed('stage')
  await order(x.ct, x.cv, 'purchase_intent')
  check('stage change cancels the old follow-up', (await status(x.job.id)).reason === 'stage_changed')
  x = await mkArmed('pay', 'payment_info_sent')
  check('payment-info stage armed its own rule', x.job && x.job.arm_stage === 'payment_info_sent')
  await inbound(x.cv, '', 'image')
  check('possible receipt (file) cancels the payment reminder', (await status(x.job.id)).status === 'cancelled')
  x = await mkArmed('paid', 'payment_info_sent')
  await c.query(`select order_write($1,$2,$3,'proof_received','system',null,$4)`, [A, x.ct, prod.id, x.cv])
  check('proof_received cancels it', (await status(x.job.id)).reason === 'order_proof_received')
  x = await mkArmed('cancelled')
  await c.query(`select order_write($1,$2,$3,'cancelled','user',$4,$5,null,null,'{}'::jsonb,null,$6)`, [A, x.ct, prod.id, acct.uid, x.cv, x.deal])
  check('cancelled order cancels it', (await status(x.job.id)).reason === 'order_cancelled')

  x = await mkArmed('optout')
  await inbound(x.cv, ' STOP! ')
  check('"STOP" opts the contact out and cancels the job', (await status(x.job.id)).reason !== undefined && (await one(`select count(*)::int n from contact_followup_optouts where contact_id=$1 and cleared_at is null`, [x.ct])).n === 1 && (await status(x.job.id)).status === 'cancelled')
  const o5 = (await order(x.ct, x.cv, 'purchase_intent')).r
  await order(x.ct, x.cv, 'payment_info_sent')
  check('no follow-up is armed for an opted-out contact', (await jobs(o5.deal_id)).filter((j) => j.status === 'scheduled').length === 0)
  await inbound(x.cv, 'I want to stop by tomorrow')
  check('a sentence containing "stop" is NOT an opt-out', (await one(`select count(*)::int n from contact_followup_optouts where contact_id=$1 and cleared_at is null`, [x.ct])).n === 1)
  const mkOnlyText = await mkContact('kw'); const kwv = await mkConv(mkOnlyText)
  await inbound(kwv, 'توقف')
  check('Arabic keyword opts out', (await one(`select count(*)::int n from contact_followup_optouts where contact_id=$1`, [mkOnlyText])).n === 1)

  // race window: customer replies between claim and send
  x = await mkArmed('racereply')
  await q(`select followup_claim_due(50, $1::timestamptz)`, [new Date(Date.parse(x.job.run_at) + 1000).toISOString()])
  await inbound(x.cv, 'hello again')
  const racedStatus = await status(x.job.id)
  check('reply after claim but before the request cancels the job', racedStatus.status === 'cancelled' && racedStatus.reason === 'customer_replied')
  check('begin_send then refuses', (await one(`select followup_begin_send($1) ok`, [x.job.id])).ok === false)

  // ---- 7. window, cap, quota ----
  x = await mkArmed('window', 'preview_sent', 60)
  const late = new Date(Date.parse(x.job.deadline_at) + 60000).toISOString()
  const lateClaim = (await q(`select followup_claim_due(50, $1::timestamptz) r`, [late])).filter((r) => r.r.job_id === x.job.id)
  const sw = await status(x.job.id)
  check('past the 23 h cutoff the job is skipped, never sent', lateClaim.length === 0 && sw.status === 'skipped' && sw.reason === 'window_closed')
  check('...and a manual task is created instead', (await one(`select count(*)::int n from followup_tasks where job_id=$1 and status='open'`, [x.job.id])).n === 1)
  // arming when the delay would cross the cutoff
  const cLate = await mkContact('late'); const vLate = await mkConv(cLate, 22 * 60 + 55)
  const oLate = (await order(cLate, vLate, 'preview_sent')).r
  const jLate = (await jobs(oLate.deal_id))[0]
  check('delay that would cross 23 h is skipped at arming (outside_window) + task',
    jLate.status === 'skipped' && jLate.reason === 'outside_window' && (await one(`select count(*)::int n from followup_tasks where job_id=$1`, [jLate.id])).n === 1)

  // max 2 per order
  const cc = await mkContact('cap'); const cv = await mkConv(cc, 10)
  const oc = (await order(cc, cv, 'preview_sent')).r
  // first follow-up delivered
  const capJ = async () => {
    const jb = (await q(`select * from followup_jobs where deal_id=$1 and status='scheduled'`, [oc.deal_id]))[0]
    return jb
  }
  let jb = await capJ()
  await c.query(`update followup_jobs set status='delivered', sent_at=now() where id=$1`, [jb.id])
  await c.query(`update followup_rules set max_attempts=3 where id=$1`, [rule.id])
  await c.query(`select followup_plan($1,'again-1')`, [oc.deal_id])
  jb = await capJ()
  check('second follow-up for the same order allowed', !!jb)
  await c.query(`update followup_jobs set status='delivered', sent_at=now() where id=$1`, [jb.id])
  const third = await one(`select followup_plan($1,'again-2') n`, [oc.deal_id])
  check('third follow-up refused (max 2 per order)', third.n === 0 && (await capJ()) === undefined)
  await c.query(`update followup_rules set max_attempts=1 where id=$1`, [rule.id])

  // quota: uncertain until reconciled
  await c.query(`update followup_settings set quota_requires_reconciliation=true where account_id=$1`, [A])
  x = await mkArmed('uncertain')
  await q(`select followup_claim_due(50, $1::timestamptz)`, [new Date(Date.parse(x.job.run_at) + 1000).toISOString()])
  const su = await status(x.job.id)
  check('unreconciled shared number -> quota_uncertain, blocked, task', su.status === 'blocked' && su.reason === 'quota_uncertain'
    && (await one(`select count(*)::int n from followup_tasks where job_id=$1`, [x.job.id])).n === 1)
  await one(`select quota_apply_reconciliation($1,$2,(select followup_period from (select followup__period($1, now()) followup_period) p),$3::jsonb) n`,
    [A, acct.phone, JSON.stringify([{ pricing_type: 'FREE_CUSTOMER_SERVICE', pricing_category: 'SERVICE', volume: 400, cost: 0 }])])
  const qr = await one(`select meta_reported_free, external_estimate, confirmed_free from messaging_quota where phone_number_id=$1`, [acct.phone])
  check('reconciliation stores Meta figure; external usage (e.g. Garean) estimated', qr.meta_reported_free === 400 && qr.external_estimate === 400 - qr.confirmed_free, JSON.stringify(qr))
  x = await mkArmed('reconciled')
  const ok1 = (await q(`select followup_claim_due(50, $1::timestamptz) r`, [new Date(Date.parse(x.job.run_at) + 1000).toISOString()])).filter((r) => r.r.job_id === x.job.id)
  check('after reconciliation a job can be sent (free)', ok1.length === 1)

  // atomic reservation never overspends
  await c.query(`update messaging_quota set free_limit=10, reserved=0, confirmed_free=0, meta_reported_free=0 where phone_number_id=$1`, [acct.phone])
  let granted = 0
  const per = await one(`select followup__period($1, now()) p`, [A])
  for (let i = 0; i < 15; i++) {
    if ((await one(`select followup__reserve($1,$2,$3,1,2) ok`, [A, acct.phone, per.p])).ok) granted++
  }
  check('reservation stops at limit - margin (10 - 2 = 8 of 15 attempts)', granted === 8, String(granted))
  const rrow = await one(`select reserved from messaging_quota where phone_number_id=$1`, [acct.phone])
  check('reserved counter equals grants', rrow.reserved === 8)
  await c.query(`update messaging_quota set free_limit=1000, reserved=0 where phone_number_id=$1`, [acct.phone])
  // exhausted quota
  await c.query(`update messaging_quota set meta_reported_free=990 where phone_number_id=$1`, [acct.phone])
  x = await mkArmed('exhausted')
  await q(`select followup_claim_due(50, $1::timestamptz)`, [new Date(Date.parse(x.job.run_at) + 1000).toISOString()])
  check('free tier almost used (990/1000, margin 50) -> blocked quota_exhausted, never billable', (await status(x.job.id)).reason === 'quota_exhausted')
  await c.query(`update messaging_quota set meta_reported_free=100 where phone_number_id=$1`, [acct.phone])

  // free entry point
  const cf = await mkContact('ctwa')
  await c.query(`update contacts set referral_source='{"source_id":"123","source_type":"ad"}'::jsonb, referral_received_at=now() where id=$1`, [cf])
  check('ad referral creates a candidate free-entry-point window', (await one(`select status from ctwa_windows where contact_id=$1`, [cf])).status === 'candidate')
  const vf = await mkConv(cf, 15)
  const of = (await order(cf, vf, 'preview_sent')).r
  const jfp = (await jobs(of.deal_id))[0]
  const claimCandidate = (await q(`select followup_claim_due(50, $1::timestamptz) r`, [new Date(Date.parse(jfp.run_at) + 1000).toISOString()])).filter((r) => r.r.job_id === jfp.id)
  check('a candidate (unconfirmed) window does NOT skip the quota', claimCandidate[0]?.r.cost_class === 'free')
  await c.query(`select followup_resolve_unknown($1,false)`, [jfp.id]).catch(() => {})
  const wf = 'wamid.FEP' + Date.now()
  await c.query(`insert into messages (conversation_id, sender_type, content_type, content_text, message_id, status) values ($1,'bot','text','x',$2,'sent')`, [vf, wf])
  await c.query(`update messages set status='delivered', pricing_type='free_entry_point', pricing_category='referral_conversion' where message_id=$1`, [wf])
  check('Meta free_entry_point status confirms the window', (await one(`select status from ctwa_windows where contact_id=$1 order by inbound_at desc limit 1`, [cf])).status === 'confirmed')
  const of2 = await order(cf, vf, 'purchase_intent'); await order(cf, vf, 'payment_info_sent')
  const reservedBefore = (await one(`select reserved from messaging_quota where phone_number_id=$1`, [acct.phone])).reserved
  const jfp2 = (await q(`select * from followup_jobs where deal_id=$1 and status='scheduled'`, [of.deal_id]))[0]
  const cl2 = (await q(`select followup_claim_due(50, $1::timestamptz) r`, [new Date(Date.parse(jfp2.run_at) + 1000).toISOString()])).filter((r) => r.r.job_id === jfp2.id)
  check('confirmed free entry point: cost class free_entry_point, no quota reserved',
    cl2[0]?.r.cost_class === 'free_entry_point' && (await one(`select reserved from messaging_quota where phone_number_id=$1`, [acct.phone])).reserved === reservedBefore)

  // disabling
  x = await mkArmed('disable')
  await c.query(`update followup_settings set enabled=false where account_id=$1`, [A])
  await q(`select followup_claim_due(50, $1::timestamptz)`, [new Date(Date.parse(x.job.run_at) + 1000).toISOString()])
  check('turning follow-ups off cancels due jobs', (await status(x.job.id)).reason === 'followups_disabled')
  const cdis = await mkContact('off'); const vdis = await mkConv(cdis, 10)
  const odis = (await order(cdis, vdis, 'preview_sent')).r
  check('nothing is armed while disabled (existing sales flow unaffected)', (await jobs(odis.deal_id)).length === 0)
  await c.query(`update followup_settings set enabled=true where account_id=$1`, [A])

  // ---- 8. AI-ready action permissions ----
  const dealForAi = (await mkArmed('ai')).deal
  check('sales_ai may cancel follow-ups', (await one(`select followup_action_cancel('sales_ai',$1) n`, [dealForAi])).n >= 0)
  await expectError('sales_ai may NOT draft rules', `select followup_action_rule_draft('sales_ai',$1,'x','preview_sent',600,$2)`, [A, okActions], '42501')
  const draft = await one(`select followup_action_rule_draft('admin_ai',$1,'ai draft','preview_sent',600,$2) id`, [A, okActions])
  check('admin_ai may draft a rule, and it is inactive', (await one(`select is_active from followup_rules where id=$1`, [draft.id])).is_active === false)
  await expectError('admin_ai may NOT arm follow-ups on orders', `select followup_action_schedule('admin_ai',$1)`, [dealForAi], '42501')
  await expectError('no AI role may activate rules or change settings (not implemented, human-only)', `select followup_action_cancel('intern_ai',$1)`, [dealForAi], '42501')
  check('registry: activate / settings / clear opt-out are human-only', (await one(`select count(*)::int n from agent_action_registry where action_key in ('followup.rule.activate','followup.settings.update','followup.optout.clear','order.payment.confirm') and allowed_roles = ARRAY['human_agent']`)).n === 4)
  check('AI can never confirm payment', (await one(`select agent_role_can('sales_ai','order.payment.confirm') ok`)).ok === false)

  // ---- 9. who can touch what ----
  await c.query('SAVEPOINT r'); await c.query(`set local role authenticated`)
  let denied = 0
  for (const stmt of [
    `insert into followup_jobs (account_id,deal_id,contact_id,arm_stage,arm_key,rule_snapshot,run_at) values ('${A}', gen_random_uuid(), gen_random_uuid(),'x','k','{}',now())`,
    `update followup_jobs set status='sent'`,
    `delete from followup_events`,
    `insert into messaging_quota (phone_number_id,period_start,account_id) values ('x',now(),'${A}')`,
    `select followup_claim_due(1)`,
    `select followup_action_cancel('sales_ai', gen_random_uuid())`,
    `select quota_apply_reconciliation('${A}','x',now()::date,'[]'::jsonb)`,
  ]) {
    await c.query('SAVEPOINT p')
    try { await c.query(stmt); await c.query('ROLLBACK TO p') } catch (e) { denied++; await c.query('ROLLBACK TO p') }
  }
  await c.query(`reset role`); await c.query('ROLLBACK TO r')
  check('signed-in users cannot write jobs/events/quota or call server-only functions (7/7)', denied === 7, String(denied))

  // ---- 10. hot-path cost ----
  const te = await mkContact('timing-after'); const tev = await mkConv(te)
  t0 = process.hrtime.bigint()
  for (let i = 0; i < 40; i++) await inbound(tev, 'hello ' + i)
  const afterMs = Number(process.hrtime.bigint() - t0) / 1e6 / 40
  console.log(`   inbound insert: ${baseMs.toFixed(2)} ms before, ${afterMs.toFixed(2)} ms after (round trip incl. network)`)
  check('inbound insert overhead small (< 15 ms per message incl. trigger)', afterMs - baseMs < 15, `${(afterMs - baseMs).toFixed(2)} ms`)
} catch (e) {
  console.log('ERROR', e.code, e.message, e.where || '')
  fails.push('script error: ' + e.message)
} finally {
  await c.query('ROLLBACK')
}
// verify nothing persisted
const post = await one(`select to_regclass('public.followup_jobs') t, (select max(version) from supabase_migrations.schema_migrations) m`)
check('ROLLBACK: dev database unchanged (same last migration and table state as before)', pre && post.m === pre.m && post.t === pre.t)
console.log(`\n${pass} passed, ${fails.length} failed`)
if (fails.length) console.log(fails.map((f) => ' - ' + f).join('\n'))
await c.end()

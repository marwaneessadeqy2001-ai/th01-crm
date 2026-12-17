// Dev-only regression run for migration 079: apply + test inside ONE transaction, then ROLLBACK.
// Needs 078 applied on dev, and: npm install --no-save pg
//   node scripts/followups-dev/dry-run-079.mjs
// Run it only while nothing else is using dev: applying 079 locks `messages` until the rollback.
// Counters are checked in months of 2001, so existing dev data cannot affect the numbers.
import fs from 'node:fs'
import { connect, assertNotProd, REPO } from './db.mjs'

assertNotProd()

// Month boundary fixtures: two instants in the same UTC month but different local months.
// Checked with Intl, independently of the database, before connecting.
const TZ = 'Asia/Tokyo' // UTC+9, no DST
const BOUNDARY = [
  { at: '2001-01-31T14:30:00Z', local: '2001-01-31' },
  { at: '2001-01-31T15:30:00Z', local: '2001-02-01' },
]
const localDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
})
for (const { at, local } of BOUNDARY) {
  const got = localDate.format(new Date(at))
  if (got !== local) throw new Error(`Bad fixture: ${at} is ${got} in ${TZ}, expected ${local}`)
}

const sql = fs.readFileSync(`${REPO}/supabase/migrations/079_late_pricing.sql`, 'utf8')
const c = await connect()
let pass = 0
const fails = []
const check = (name, ok, extra = '') => {
  if (ok) pass++
  else fails.push(name)
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !extra ? '' : `  [${extra}]`}`)
}
const q = async (text, params) => (await c.query(text, params)).rows
const one = async (text, params) => (await q(text, params))[0]

await c.query('BEGIN')
try {
  await c.query(sql)
  await c.query(sql)
  check('079 applies, and re-applies, in one transaction', true)

  const acct = await one(`select a.id, a.owner_user_id uid, w.phone_number_id phone
      from accounts a join whatsapp_config w on w.account_id = a.id limit 1`)
  if (!acct) throw new Error('Need a dev account with a WhatsApp config')
  const A = acct.id
  const PHONE = acct.phone
  await c.query(
    `insert into followup_settings (account_id, timezone) values ($1,$2)
     on conflict (account_id) do update set timezone = excluded.timezone`, [A, TZ])
  const contact = (await one(
    `insert into contacts (user_id, account_id, phone, name)
     values ($1,$2,'2127'||lpad((random()*99999999)::int::text,8,'0'),'dry 079') returning id`,
    [acct.uid, A])).id
  const conv = (await one(
    `insert into conversations (user_id, account_id, contact_id) values ($1,$2,$3) returning id`,
    [acct.uid, A, contact])).id

  const mk = async (status, deliveredAt = null, extra = {}) => (await one(
    `insert into messages (conversation_id, sender_type, content_type, content_text, status, delivered_at, pricing_subtype)
     values ($1,'bot','text','079 fixture',$2,$3,$4) returning id`,
    [conv, status, deliveredAt, extra.subtype ?? null])).id
  const set = (id, assignments) => one(
    `update messages set ${assignments} where id = $1
     returning status, delivered_at, read_at, quota_counted_at::text counted, quota_error`, [id])
  const free = (id) => set(id, `pricing_subtype = 'free_tier'`)
  const count = async (month, account = A, phone = PHONE) => (await one(
    `select coalesce(sum(confirmed_free),0)::int n from messaging_quota
      where phone_number_id = $1 and account_id = $2 and period_start = $3::date`,
    [phone, account, month])).n
  const thisMonth = (await one(`select followup__period($1, now())::text m`, [A])).m
  const uncounted = (r, error) => r.counted === null && r.quota_error === error

  // ---- late pricing ----
  for (const [status, month] of [['delivered', '2001-03'], ['read', '2001-04']]) {
    const id = await mk(status, `${month}-10T12:00:00Z`)
    const r = await free(id)
    check(`late pricing on ${status}: counted in the delivery month`,
      r.counted !== null && r.status === status && (await count(`${month}-01`)) === 1)
    await free(id)
    await free(id)
    if (status === 'delivered') await set(id, `status = 'read'`)
    check(`late pricing on ${status}: duplicates and later read add nothing`,
      (await count(`${month}-01`)) === 1)
  }

  // ---- fresh delivery: counted once, by 079 only ----
  const before = await count(thisMonth)
  const fresh = await mk('sent')
  const fr = await set(fresh, `status = 'delivered', pricing_subtype = 'free_tier'`)
  check('fresh delivery counts exactly once, delivered_at stamped by 078',
    fr.counted !== null && fr.delivered_at !== null && (await count(thisMonth)) === before + 1)
  const early = await mk('sent', null, { subtype: 'free_tier' })
  await set(early, `status = 'read'`)
  check('pricing stored while sent, then read: counted once', (await count(thisMonth)) === before + 2)
  const other = await mk('sent')
  const or = await set(other, `status = 'delivered', pricing_subtype = 'other'`)
  check('non free-tier delivery: not counted, no error',
    uncounted(or, null) && (await count(thisMonth)) === before + 2)

  // ---- billing period ----
  const moved = await mk('delivered', '2001-05-10T12:00:00Z')
  await set(moved, `status = 'read', pricing_subtype = 'free_tier'`)
  check('delivered->read with pricing uses the delivery month, not now',
    (await count('2001-05-01')) === 1 && (await count(thisMonth)) === before + 2)
  for (const { at } of BOUNDARY) await free(await mk('delivered', at))
  check('month boundary follows the account timezone',
    (await count('2001-02-01')) === 1 && (await count('2001-01-01')) === 1)

  // ---- legacy rows: delivered before 078, no delivery time ----
  const legacy = await mk('delivered')
  const lr = await free(legacy)
  check('legacy late pricing: update succeeds, not counted', uncounted(lr, 'delivery_time_unknown'))
  const lr2 = await set(legacy, `status = 'read'`)
  check('legacy then read: 078 does not fall back to counting',
    lr2.status === 'read' && uncounted(lr2, 'delivery_time_unknown') && (await count(thisMonth)) === before + 2)
  const legacy2 = await mk('delivered')
  await set(legacy2, `status = 'read'`)
  const l2 = await free(legacy2)
  check('legacy read first, pricing later: still not counted',
    uncounted(l2, 'delivery_time_unknown') && (await count(thisMonth)) === before + 2)

  // ---- failures never block the status, never count, are recorded ----
  const failure = async (name, breakIt, error, andThen) => {
    await c.query('SAVEPOINT f')
    const late = await mk('delivered', '2001-07-10T12:00:00Z')
    const now = await mk('sent')
    await breakIt()
    const r1 = await free(late)
    check(`${name}: late pricing stored, not counted, recorded`, uncounted(r1, error), r1.quota_error)
    const r2 = await set(now, `status = 'delivered', pricing_subtype = 'free_tier'`)
    check(`${name}: status still advances, 078 does not count`,
      r2.status === 'delivered' && r2.delivered_at !== null && uncounted(r2, error), r2.quota_error)
    const r3 = await set(late, `status = 'read'`)
    check(`${name}: later read advances, still not counted`,
      r3.status === 'read' && r3.read_at !== null && uncounted(r3, error), r3.quota_error)
    if (andThen) await andThen(late)
    await c.query('ROLLBACK TO SAVEPOINT f')
  }

  await failure('no whatsapp_config',
    () => c.query('delete from whatsapp_config where account_id = $1', [A]), 'missing_config')
  await failure('blank phone',
    () => c.query(`update whatsapp_config set phone_number_id = '  ' where account_id = $1`, [A]),
    'blank_phone')
  await failure('unexpected error (bad timezone)',
    () => c.query(`update followup_settings set timezone = 'Nowhere/Zone' where account_id = $1`, [A]),
    'error:22023',
    async (id) => {
      await c.query(`update followup_settings set timezone = 'UTC' where account_id = $1`, [A])
      const r = await free(id)
      check('manual retry after fixing the cause counts once and clears the error',
        r.counted !== null && r.quota_error === null && (await count('2001-07-01')) === 1)
    })

  let B = (await one('select id from accounts where id <> $1 limit 1', [A]))?.id
  if (!B) {
    await c.query(`insert into auth.users (id, email) values (gen_random_uuid(), 'dry079@example.invalid')`)
    B = (await one('select id from accounts where id <> $1 limit 1', [A]))?.id
  }
  if (!B) throw new Error('Need a second account for the isolation case')
  await c.query(
    `insert into messaging_quota (phone_number_id, period_start, account_id, confirmed_free)
     values ($1,'2001-07-01',$2,7), ($1,$3::date,$2,7)
     on conflict (phone_number_id, period_start) do update set account_id = $2, confirmed_free = 7`,
    [PHONE, B, thisMonth])
  await failure('account mismatch', async () => {}, 'account_mismatch', async () => {
    check('other account counter untouched', (await count('2001-07-01', B)) === 7
      && (await count(thisMonth, B)) === 7)
  })

  // ---- existing side effects ----
  await c.query('SAVEPOINT s')
  const fep = await mk('sent')
  const fe = await set(fep, `status = 'delivered', pricing_type = 'free_entry_point'`)
  const win = await one(`select count(*)::int n from ctwa_windows where contact_id = $1 and status = 'confirmed'`, [contact])
  check('078 side effects kept (delivered_at, CTWA confirmation)', fe.delivered_at !== null && win.n === 1)
  await c.query('ROLLBACK TO SAVEPOINT s')

  const masked = await one(`select count(*)::int n from messages where quota_counted_at = '-infinity'`)
  check('the mask value is never stored', masked.n === 0)
} catch (e) {
  fails.push('script error')
  console.error(e.message)
} finally {
  try { await c.query('ROLLBACK') } finally { await c.end() }
}
console.log(`${pass} passed, ${fails.length} failed. Rolled back.`)
process.exit(fails.length ? 1 : 0)

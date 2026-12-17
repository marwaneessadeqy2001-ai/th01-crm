// Dev-only concurrency checks for migration 079 on separate connections. Needs 079 APPLIED on dev
// (separate connections cannot see an uncommitted migration), and: npm install --no-save pg
//   node scripts/followups-dev/concurrency-079.mjs
// Commits a throwaway contact + messages, and claims four counter rows (months of 2001) that must
// not exist yet. Only those rows are deleted. Run while dev is idle: any other change to the test
// phone's counters fails the run. The dev pooler allows 15 connections.
import { connect, assertNotProd } from './db.mjs'

assertNotProd()
const N = 10
const MONTHS = ['2001-06', '2001-08', '2001-09', '2001-10']
const MARKER = `079 concurrency ${Date.now()}`
const results = []
const check = (name, ok) => {
  results.push(ok)
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
}
const fail = (step, e) => check(`${step}: ${e.message}`, false)

const admin = await connect()
const one = async (text, params) => (await admin.query(text, params)).rows[0]
const clients = []
const inflight = [] // every concurrent batch, settled; awaited before any cleanup
const owned = [] // counter months inserted by this run
let account = null
let phone = null
let before = null // the phone's counter rows before the run

const quotaRows = async (c) => JSON.stringify((await c.query(
  `select period_start::text, account_id, confirmed_free, reserved from messaging_quota
    where phone_number_id = $1 order by period_start`, [phone])).rows)

// Waits for all of them, then reports the first failure.
const settle = async (queries) => {
  const batch = Promise.allSettled(queries)
  inflight.push(batch)
  return batch
}
const unwrap = (settled) => {
  const bad = settled.find((r) => r.status === 'rejected')
  if (bad) throw bad.reason
  return settled.map((r) => r.value)
}

try {
  const a = await one(`select a.id, a.owner_user_id uid, w.phone_number_id phone
      from accounts a join whatsapp_config w on w.account_id = a.id limit 1`)
  if (!a) throw new Error('Need a dev account with a WhatsApp config')
  account = a.id
  phone = a.phone
  before = await quotaRows(admin)

  // allSettled: connections that did open are kept, so they get closed.
  const opened = await Promise.allSettled(Array.from({ length: N }, () => connect()))
  clients.push(...opened.filter((r) => r.status === 'fulfilled').map((r) => r.value))
  unwrap(opened)
  for (const c of clients) await c.query(`set statement_timeout = '30s'`)

  for (const month of MONTHS) {
    const row = await one(`insert into messaging_quota (phone_number_id, period_start, account_id)
        values ($1,$2,$3) on conflict do nothing returning 1`, [phone, `${month}-01`, account])
    if (!row) throw new Error(`Counter row ${month} already exists; not touching it`)
    owned.push(`${month}-01`)
  }

  const contact = (await one(`insert into contacts (user_id, account_id, phone, name)
      values ($1,$2,'2127'||lpad((random()*99999999)::int::text,8,'0'),$3) returning id`,
    [a.uid, a.id, MARKER])).id
  const conv = (await one(`insert into conversations (user_id, account_id, contact_id)
      values ($1,$2,$3) returning id`, [a.uid, a.id, contact])).id
  const mk = async (month) => (await one(`insert into messages
      (conversation_id, sender_type, content_type, content_text, status, delivered_at)
      values ($1,'bot','text',$2,'delivered',$3) returning id`,
    [conv, MARKER, `${month}-15T12:00:00Z`])).id
  const count = async (month) => (await one(`select coalesce(sum(confirmed_free),0)::int n
      from messaging_quota where phone_number_id = $1 and account_id = $2 and period_start = $3`,
    [phone, account, `${month}-01`])).n
  const FREE = `update messages set pricing_subtype = 'free_tier' where id = $1`

  // Hold the row, queue every writer behind it, then release: a guaranteed overlap.
  const race = async (month, writers) => {
    const id = await mk(month)
    await admin.query('begin')
    await admin.query('select 1 from messages where id = $1 for update', [id])
    const pending = settle(clients.map((c, i) => c.query(writers(i), [id])))
    await new Promise((resolve) => setTimeout(resolve, 500))
    await admin.query('commit')
    unwrap(await pending)
    return count(month)
  }

  check(`${N} duplicate pricing updates of one message count once`,
    (await race('2001-06', () => FREE)) === 1)
  check('pricing racing delivered->read counts once, in the delivery month',
    (await race('2001-08', (i) => i % 2
      ? FREE
      : `update messages set status = 'read' where id = $1 and status = 'delivered'`)) === 1)

  const ids = []
  for (let i = 0; i < N; i++) ids.push(await mk('2001-09'))
  unwrap(await settle(clients.map((c, i) => c.query(FREE, [ids[i]]))))
  check(`${N} different messages at once: no lost increment`, (await count('2001-09')) === N)

  // A held counter row must not block the message update.
  const first = await mk('2001-10')
  await admin.query(FREE, [first])
  const second = await mk('2001-10')
  await admin.query('begin')
  await admin.query(`select 1 from messaging_quota
      where phone_number_id = $1 and period_start = '2001-10-01' for update`, [phone])
  const started = Date.now()
  const [locked] = unwrap(await settle([clients[0].query(
    `update messages set status = 'read', pricing_subtype = 'free_tier' where id = $1
     returning status, quota_counted_at, quota_error`, [second])]))
  const r = locked.rows[0]
  const ms = Date.now() - started
  await admin.query('rollback')
  check(`locked counter: status advances after lock_timeout (${ms} ms), recorded, not counted`,
    r.status === 'read' && r.quota_counted_at === null && r.quota_error === 'error:55P03'
    && ms < 6000 && (await count('2001-10')) === 1)
} catch (e) {
  fail('test', e)
} finally {
  // Release any held lock first so queued writers can finish, then wait for them.
  await admin.query('rollback').catch((e) => fail('rollback', e))
  await Promise.all(inflight)
  await Promise.allSettled([...clients, admin].map((c) => c.end()))
  await cleanup()
}

// On a new connection, in case the admin one broke.
async function cleanup() {
  if (before === null) return // nothing was written
  let c
  try {
    c = await connect()
    // By marker, so a row is found even if its insert reply was lost.
    // Cascades to the conversation and messages.
    await c.query('delete from contacts where account_id = $1 and name = $2', [account, MARKER])
    await c.query(`delete from messaging_quota where phone_number_id = $1 and account_id = $2
        and period_start = any($3::date[])`, [phone, account, owned])
    const left = (await c.query(`select
        (select count(*) from contacts where name = $1)::int contacts,
        (select count(*) from messages where content_text = $1)::int messages`, [MARKER])).rows[0]
    check(`cleanup: no fixtures left (${left.contacts} contacts, ${left.messages} messages)`,
      left.contacts === 0 && left.messages === 0)
    const after = await quotaRows(c)
    check('cleanup: counter rows are as before the run', after === before)
    if (after !== before) console.error(`before: ${before}\nafter:  ${after}`)
  } catch (e) {
    fail(`cleanup incomplete, remove fixtures named "${MARKER}" and counter months ${owned.join(', ')}`, e)
  } finally {
    await c?.end().catch(() => {})
  }
}

const ok = results.length > 0 && results.every(Boolean)
console.log(ok ? 'PASS' : 'FAIL')
process.exit(ok ? 0 : 1)

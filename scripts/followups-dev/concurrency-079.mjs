// Dev-only concurrency checks for migration 079 on separate connections. Needs 079 APPLIED on dev
// (separate connections cannot see an uncommitted migration), and: npm install --no-save pg
//   node scripts/followups-dev/concurrency-079.mjs
// Commits a throwaway contact + messages and counts into months of 2001; both are removed at the
// end, even on failure. The dev pooler allows 15 connections.
import { connect, assertNotProd } from './db.mjs'

assertNotProd()
const N = 10
const admin = await connect()
let clients = []
let contact = null
let phone = null
let account = null
const results = []
const check = (name, ok) => {
  results.push(ok)
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
}
const one = async (text, params) => (await admin.query(text, params)).rows[0]

try {
  const a = await one(`select a.id, a.owner_user_id uid, w.phone_number_id phone
      from accounts a join whatsapp_config w on w.account_id = a.id limit 1`)
  account = a.id
  phone = a.phone
  const used = await one(`select count(*)::int n from messaging_quota
      where phone_number_id = $1 and period_start between '2001-01-01' and '2001-12-01'`, [phone])
  if (used.n) throw new Error('2001 counter rows already exist; not touching them')
  contact = (await one(`insert into contacts (user_id, account_id, phone, name)
      values ($1,$2,'2127'||lpad((random()*99999999)::int::text,8,'0'),'dry 079 conc') returning id`,
    [a.uid, a.id])).id
  const conv = (await one(`insert into conversations (user_id, account_id, contact_id)
      values ($1,$2,$3) returning id`, [a.uid, a.id, contact])).id
  const mk = async (month) => (await one(`insert into messages
      (conversation_id, sender_type, content_type, content_text, status, delivered_at)
      values ($1,'bot','text','079 concurrency','delivered',$2) returning id`,
    [conv, `${month}-15T12:00:00Z`])).id
  const count = async (month) => (await one(`select coalesce(sum(confirmed_free),0)::int n
      from messaging_quota where phone_number_id = $1 and account_id = $2 and period_start = $3`,
    [phone, account, `${month}-01`])).n
  clients = await Promise.all(Array.from({ length: N }, () => connect()))
  const FREE = `update messages set pricing_subtype = 'free_tier' where id = $1`

  // Hold the row, queue every writer behind it, then release: a guaranteed overlap.
  const race = async (month, writers) => {
    const id = await mk(month)
    await admin.query('begin')
    await admin.query('select 1 from messages where id = $1 for update', [id])
    const pending = Promise.all(clients.map((c, i) => c.query(writers(i), [id])))
    await new Promise((resolve) => setTimeout(resolve, 500))
    await admin.query('commit')
    await pending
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
  await Promise.all(clients.map((c, i) => c.query(FREE, [ids[i]])))
  check(`${N} different messages at once: no lost increment`, (await count('2001-09')) === N)

  // A held counter row must not block the message update.
  const first = await mk('2001-10')
  await admin.query(FREE, [first])
  const second = await mk('2001-10')
  await admin.query('begin')
  await admin.query(`select 1 from messaging_quota
      where phone_number_id = $1 and period_start = '2001-10-01' for update`, [phone])
  const started = Date.now()
  const r = (await clients[0].query(
    `update messages set status = 'read', pricing_subtype = 'free_tier' where id = $1
     returning status, quota_counted_at, quota_error`, [second])).rows[0]
  const ms = Date.now() - started
  await admin.query('rollback')
  check(`locked counter: status advances after lock_timeout (${ms} ms), recorded, not counted`,
    r.status === 'read' && r.quota_counted_at === null && r.quota_error === 'error:55P03'
    && ms < 6000 && (await count('2001-10')) === 1)
} catch (e) {
  results.push(false)
  console.error(e.message)
} finally {
  await admin.query('rollback')
  await Promise.all(clients.map((c) => c.end()))
  // Cascades to the conversation and messages.
  if (contact) {
    await admin.query('delete from contacts where id = $1', [contact])
    await admin.query(`delete from messaging_quota where phone_number_id = $1 and account_id = $2
        and period_start between '2001-01-01' and '2001-12-01'`, [phone, account])
    const left = await one('select count(*)::int n from messages where content_text = $1', ['079 concurrency'])
    console.log('cleanup rows left:', left.n)
  }
  await admin.end()
}
const ok = results.length > 0 && results.every(Boolean)
console.log(ok ? 'PASS' : 'FAIL')
process.exit(ok ? 0 : 1)

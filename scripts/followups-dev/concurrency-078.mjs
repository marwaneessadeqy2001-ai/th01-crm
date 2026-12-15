// Dev-only. 12 separate connections reserve free-tier quota at once on a throwaway phone key;
// exactly the limit (5) must be granted. Needs migration 078 applied, and: npm install --no-save pg
//   node scripts/followups-dev/concurrency-078.mjs
// The throwaway row is removed even when the check fails. The dev pooler allows 15 connections.
import { connect, assertNotProd } from './db.mjs'

assertNotProd()
const LIMIT = 5
const N = 12
const PHONE = 'DRY-CONC-' + Date.now()
const PERIOD = '2099-01-01'
const admin = await connect()
let clients = []
let ok = false
try {
  const { rows: [a] } = await admin.query('select id from accounts limit 1')
  await admin.query(
    'insert into messaging_quota (phone_number_id, period_start, account_id, free_limit) values ($1,$2,$3,$4)',
    [PHONE, PERIOD, a.id, LIMIT],
  )
  clients = await Promise.all(Array.from({ length: N }, () => connect()))
  const res = await Promise.all(
    clients.map((c) =>
      c.query('select followup__reserve($1,$2,$3,1,0) ok', [a.id, PHONE, PERIOD]).then((r) => r.rows[0].ok),
    ),
  )
  const granted = res.filter(Boolean).length
  const { rows: [q] } = await admin.query('select reserved from messaging_quota where phone_number_id=$1', [PHONE])
  console.log(`${N} concurrent reservations, limit ${LIMIT}: granted=${granted}, reserved=${q.reserved}`)
  ok = granted === LIMIT && q.reserved === LIMIT
} finally {
  await admin.query('delete from messaging_quota where phone_number_id like $1', ['DRY-CONC-%'])
  const { rows: [left] } = await admin.query("select count(*)::int n from messaging_quota where phone_number_id like 'DRY-CONC-%'")
  console.log('cleanup rows left:', left.n)
  await Promise.all(clients.map((c) => c.end()))
  await admin.end()
}
console.log(ok ? 'PASS' : 'FAIL')
process.exit(ok ? 0 : 1)

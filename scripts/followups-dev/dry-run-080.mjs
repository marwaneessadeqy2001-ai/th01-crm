// T-014 DEV-only transactional dry run of the reviewed candidate migration 080
// (.next/T014-7594433/T014-review.patch: redeem_invitation protects the 078 tables).
//
//   node scripts/followups-dev/dry-run-080.mjs
//
// Applies the candidate INSIDE ONE TRANSACTION, runs every QA-021 scenario with disposable fixtures
// (auth.users rows, which the signup trigger turns into accounts), and ALWAYS ends with ROLLBACK:
// there is no COMMIT in this file. Migration 080 is never installed. Afterwards a NEW connection
// compares the database with a snapshot taken before (row counts of every public table, function
// definitions, triggers, applied migrations, auth.users).
// Concurrency needs two sessions that can both see the new function, i.e. a committed migration:
// it is NOT covered here.
// Needs: npm install --no-save pg. DEV database only (db.mjs refuses production).
import fs from 'node:fs'
import crypto from 'node:crypto'
import { connect, assertNotProd, REPO } from './db.mjs'

assertNotProd()

// ---- the candidate, extracted from the reviewed patch (never edited) ----
const patchPath = `${REPO}/.next/T014-7594433/T014-review.patch`
const patchText = fs.readFileSync(patchPath, 'utf8').replace(/\r/g, '')
const start = patchText.indexOf('+++ b/supabase/migrations/080_redeem_invitation_followups.sql')
const end = patchText.indexOf('diff --git', start)
const MIG = patchText.slice(start, end).split('\n').slice(2).filter((l) => l.startsWith('+')).map((l) => l.slice(1)).join('\n')
console.log('candidate sha256', crypto.createHash('sha256').update(MIG).digest('hex').slice(0, 16), 'lines', MIG.split('\n').length)
if (!MIG.includes('v_seed_only') || /\bCOMMIT\b/i.test(MIG)) throw new Error('candidate extraction failed')

let pass = 0
const fails = []
const check = (name, ok, extra = '') => {
  if (ok) pass++
  else fails.push(name + (extra ? ` -- ${extra}` : ''))
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : extra ? '  [' + extra + ']' : ''}`)
}

// ---- snapshot of the whole database state (used before and after) ----
async function snapshot(c) {
  const tables = (await c.query(`select schemaname s, tablename t from pg_tables where schemaname in ('public') order by 1,2`)).rows
  const counts = {}
  for (const { s, t } of tables) counts[`${s}.${t}`] = (await c.query(`select count(*)::int n from ${s}."${t}"`)).rows[0].n
  counts['auth.users'] = (await c.query(`select count(*)::int n from auth.users`)).rows[0].n
  const fns = (await c.query(`select p.oid::regprocedure::text sig, md5(pg_get_functiondef(p.oid)) h, p.proacl::text acl from pg_proc p where pronamespace='public'::regnamespace and prokind='f' order by 1`)).rows
  const trig = (await c.query(`select tgrelid::regclass::text t, tgname, tgenabled from pg_trigger where not tgisinternal order by 1,2`)).rows
  const mig = (await c.query(`select version from supabase_migrations.schema_migrations order by 1`)).rows.map((r) => r.version)
  const fixtures = (await c.query(`select count(*)::int n from auth.users where email like 'dry080-%'`)).rows[0].n
  return { counts, fns, trig, mig, fixtures }
}

// ======================= preflight on a separate connection =======================
const pre = await connect()
const before = await snapshot(pre)
const idle = (await pre.query(`select count(*)::int n from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid() and state <> 'idle' and state is not null`)).rows[0].n
const live = (await pre.query(`select count(*)::int n from followup_jobs where status in ('scheduled','sending')`)).rows[0].n
await pre.end()
console.log('preflight: latest migration', before.mig.at(-1), '| non-idle other sessions', idle, '| live follow-up jobs', live)
if (before.mig.at(-1) !== '079' || before.mig.includes('080')) throw new Error('STOP: DEV is not at exactly 079')
if (idle !== 0 || live !== 0) throw new Error('STOP: DEV is not idle')
if (before.fixtures !== 0) throw new Error('STOP: leftover dry080 fixtures exist')

// ======================= the transaction =======================
const c = await connect()
const q = async (text, params) => (await c.query(text, params)).rows
const one = async (text, params) => (await q(text, params))[0]
let n = 0
async function sp(fn) { // run fn inside a savepoint that is always rolled back
  const name = `sp${++n}`
  await c.query(`SAVEPOINT ${name}`)
  try { return await fn() } finally { await c.query(`ROLLBACK TO SAVEPOINT ${name}`); await c.query(`RELEASE SAVEPOINT ${name}`) }
}
async function tryCall(text, params, role) {
  await c.query('SAVEPOINT t')
  try {
    if (role) await c.query(`SET LOCAL ROLE ${role}`)
    const r = await c.query(text, params)
    if (role) await c.query('RESET ROLE')
    await c.query('RELEASE SAVEPOINT t')
    return { ok: true, rows: r.rows }
  } catch (e) {
    await c.query('ROLLBACK TO SAVEPOINT t')
    await c.query('RELEASE SAVEPOINT t')
    return { ok: false, code: e.code, msg: e.message }
  }
}

let TAG = 0
const tok = () => crypto.randomBytes(8).toString('hex')
const roleLabel = (await one(`select e.enumlabel l from pg_enum e join pg_type t on t.oid=e.enumtypid where t.typname = (select udt_name from information_schema.columns where table_name='account_invitations' and column_name='role') and e.enumlabel <> 'owner' order by e.enumsortorder limit 1`)).l

async function mkUser() {
  const email = `dry080-${Date.now()}-${++TAG}@example.invalid`
  const uid = (await one(`insert into auth.users (id, email) values (gen_random_uuid(), $1) returning id`, [email])).id
  const acct = (await one(`select account_id from profiles where user_id = $1`, [uid])).account_id
  return { uid, acct }
}
async function mkInvite(toAccount, expires = `now() + interval '1 day'`) {
  const hash = tok()
  await q(`insert into account_invitations (account_id, token_hash, role, expires_at) values ($1,$2,$3::${(await one(`select udt_name u from information_schema.columns where table_name='account_invitations' and column_name='role'`)).u}, ${expires})`, [toAccount, hash, roleLabel])
  return hash
}
const as = (uid) => q(`select set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claims', $2, true)`, [uid, JSON.stringify({ sub: uid, role: 'authenticated' })])
const redeem = (uid, hash, role = 'authenticated') => as(uid).then(() => tryCall(`select public.redeem_invitation($1) r`, [hash], role))
const seed = (...accts) => q(`select followup_ensure_defaults(id) from accounts where id = any($1)`, [accts]) // ONE statement, like 078's backfill
const FK = (await q(`select distinct conrelid::regclass::text t from pg_constraint where contype='f' and confrelid='public.accounts'::regclass order by 1`)).map((r) => r.t)
const COUNTS_SQL = `select json_build_object(${FK.map((t) => `'${t}', (select count(*)::int from public."${t}" where account_id = $1)`).join(', ')}) j`
const countsObj = async (acct) => (await one(COUNTS_SQL, [acct])).j
const counts = async (acct) => JSON.stringify(await countsObj(acct))
// profiles of the inviting account legitimately grow when someone joins
const countsNoProfiles = async (acct) => { const o = await countsObj(acct); delete o.profiles; return JSON.stringify(o) }
const exists = async (acct) => (await one(`select count(*)::int n from accounts where id=$1`, [acct])).n === 1
const BLOCK = (r) => !r.ok && r.code === '23505' && /already contains data/.test(r.msg)

await c.query('BEGIN')
try {
  await c.query(`SET LOCAL lock_timeout = '5s'`)
  await c.query(`SET LOCAL statement_timeout = '60s'`)

  // ---- install the candidate (inside the transaction only) ----
  const fnBefore = await one(`select pg_get_userbyid(proowner) owner, prosecdef, proacl::text acl, proconfig::text cfg, md5(pg_get_functiondef(oid)) h from pg_proc where proname='redeem_invitation' and pronamespace='public'::regnamespace`)
  await c.query(MIG)
  const fnAfter = await one(`select pg_get_userbyid(proowner) owner, prosecdef, proacl::text acl, proconfig::text cfg, md5(pg_get_functiondef(oid)) h, pg_get_functiondef(oid) def from pg_proc where proname='redeem_invitation' and pronamespace='public'::regnamespace`)
  check('candidate replaced the function (definition changed, now has the seed check)', fnAfter.h !== fnBefore.h && fnAfter.def.includes('v_seed_only'))
  check('permissions unchanged by CREATE OR REPLACE: owner, SECURITY DEFINER, ACL, search_path',
    fnBefore.owner === fnAfter.owner && fnBefore.prosecdef === fnAfter.prosecdef && fnBefore.acl === fnAfter.acl && fnBefore.cfg === fnAfter.cfg,
    `${fnBefore.acl} -> ${fnAfter.acl}`)
  console.log('  ACL on DEV:', fnAfter.acl, '| config', fnAfter.cfg)

  // ---- catalog completeness: every table with an FK to accounts is guarded ----
  const exempt = new Set(['profiles', 'account_invitations', 'member_presence', 'pending_message_statuses'])
  const unguarded = FK.filter((t) => !exempt.has(t) && !new RegExp(`FROM\\s+${t}\\s+WHERE\\s+account_id\\s*=\\s*v_old_account_id`, 'i').test(fnAfter.def))
  check(`all ${FK.length} FK tables of accounts are guarded or exempt (live catalog, not a source scan)`, unguarded.length === 0, unguarded.join(','))
  const N9 = ['followup_settings', 'followup_rules', 'messaging_quota', 'messaging_usage_snapshots', 'ctwa_windows', 'followup_jobs', 'followup_events', 'followup_tasks', 'contact_followup_optouts']
  check('the nine 078 account-scoped tables exist in DEV and are all guarded', N9.every((t) => FK.includes(t) && new RegExp(`FROM\\s+${t}\\s+WHERE\\s+account_id\\s*=\\s*v_old_account_id`).test(fnAfter.def)))

  // ---- shared fixtures: the inviter account Y and an unrelated seeded account Z ----
  const Y = await mkUser()
  const Z = await mkUser()
  await q(`insert into products (account_id, code, name, price) values ($1,'dry80','Dry product',10)`, [Y.acct])
  await q(`insert into contacts (user_id, account_id, phone, name) values ($1,$2,'212700000001','dry y')`, [Y.uid, Y.acct])
  await seed(Y.acct, Z.acct)
  const yBefore = await countsNoProfiles(Y.acct)
  const yProfiles = (await countsObj(Y.acct)).profiles
  const yBeforeFull = await counts(Y.acct)
  const zBefore = await counts(Z.acct)
  const zRules = (await one(`select md5(string_agg(r::text, '|' order by id)) h from followup_rules r where account_id=$1`, [Z.acct])).h

  // ======================= A. accepting =======================
  await sp(async () => {
    const X = await mkUser() // brand-new signup: no follow-up rows at all
    const hash = await mkInvite(Y.acct)
    check('A1 new signup with no follow-up rows has none (nothing seeds new accounts)', (await one(`select count(*)::int n from followup_settings where account_id=$1`, [X.acct])).n === 0)
    const r = await redeem(X.uid, hash)
    check('A1 account without follow-up rows accepts the invitation (as role authenticated)', r.ok && r.rows[0].r === Y.acct, r.msg)
    check('A1 old account deleted, profile moved, invitation consumed',
      !(await exists(X.acct)) && (await one(`select account_id from profiles where user_id=$1`, [X.uid])).account_id === Y.acct &&
      (await one(`select accepted_at is not null a, accepted_by_user_id b from account_invitations where token_hash=$1`, [hash])).a)
  })
  await sp(async () => {
    const X = await mkUser()
    await seed(X.acct) // untouched seed: 1 settings row + 3 example rules, one transaction, one now()
    const seeded = await one(`select (select count(*)::int from followup_settings where account_id=$1) s, (select count(*)::int from followup_rules where account_id=$1) r`, [X.acct])
    check('A2 the fixture really holds the untouched seed (1 settings, 3 rules)', seeded.s === 1 && seeded.r === 3)
    const hash = await mkInvite(Y.acct)
    const r = await redeem(X.uid, hash)
    check('A2 untouched seeded account accepts the invitation', r.ok && r.rows[0].r === Y.acct, `${r.code} ${r.msg}`)
    check('A2 only the old account and its seed are gone',
      !(await exists(X.acct)) && (await one(`select count(*)::int n from followup_rules where account_id=$1`, [X.acct])).n === 0 && (await one(`select count(*)::int n from followup_settings where account_id=$1`, [X.acct])).n === 0)
    const yNow = await countsObj(Y.acct)
    const was = JSON.parse(yBeforeFull)
    const diff = Object.keys(yNow).filter((k) => k !== 'profiles' && k !== 'account_invitations' && yNow[k] !== was[k]).map((k) => `${k} ${was[k]}->${yNow[k]}`)
    check('A2 inviter account Y is exactly as before, apart from the one new member', diff.length === 0 && yNow.profiles === yProfiles + 1, `${diff.join(', ')} profiles ${yProfiles}->${yNow.profiles}`)
    check('A2 unrelated seeded account Z is untouched (counts and rule contents)',
      (await counts(Z.acct)) === zBefore && (await one(`select md5(string_agg(r::text, '|' order by id)) h from followup_rules r where account_id=$1`, [Z.acct])).h === zRules)
  })

  // ======================= B/C. customized settings and rules block =======================
  const blockCase = async (name, mutate, opts = {}) => sp(async () => {
    const X = await mkUser()
    await seed(X.acct)
    if (opts.trigger) await q(`alter table ${opts.trigger} disable trigger set_updated_at`)
    await mutate(X)
    if (opts.trigger) await q(`alter table ${opts.trigger} enable trigger set_updated_at`)
    const before = await counts(X.acct)
    const hash = await mkInvite(Y.acct)
    const r = await redeem(X.uid, hash)
    check(`${name}: blocked with "already contains data"`, BLOCK(r), r.ok ? 'REDEEMED' : `${r.code} ${r.msg}`)
    check(`${name}: nothing deleted or moved`,
      (await exists(X.acct)) && (await counts(X.acct)) === before &&
      (await one(`select account_id from profiles where user_id=$1`, [X.uid])).account_id === X.acct &&
      (await one(`select accepted_at is null a from account_invitations where token_hash=$1`, [hash])).a)
  })
  const S = (set) => (X) => q(`update followup_settings set ${set} where account_id=$1`, [X.acct])
  for (const [label, set] of [
    ['enabled', 'enabled = true'], ['window', 'window_cutoff_minutes = 600'], ['max per order', 'max_followups_per_order = 3'],
    ['min gap', 'min_gap_minutes = 30'], ['quiet hours', `quiet_start = '21:00', quiet_end = '08:00'`], ['timezone', `timezone = 'Africa/Casablanca'`],
    ['safety margin', 'quota_safety_margin = 0'], ['reconciliation flag', 'quota_requires_reconciliation = false'],
    ['reconcile age', 'quota_max_reconcile_age_hours = 12'], ['keyword added', `optout_keywords = optout_keywords || ARRAY['halt']`],
    ['keywords reordered', `optout_keywords = ARRAY(select k from unnest(optout_keywords) k order by k)`],
  ]) await blockCase(`B settings: ${label} changed`, S(set))
  await blockCase('B settings: a later no-op re-save (updated_at moved)', (X) => q(`update followup_settings set updated_at = updated_at + interval '1 second' where account_id=$1`, [X.acct]), { trigger: 'followup_settings' })
  await blockCase('B settings row deleted while rules remain', (X) => q(`delete from followup_settings where account_id=$1`, [X.acct]))

  const R = (set, where = 'true') => (X) => q(`update followup_rules set ${set} where account_id=$1 and id = (select id from followup_rules where account_id=$1 and ${where} order by trigger_stage limit 1)`, [X.acct])
  for (const [label, set] of [
    ['name edited', `name = 'My reminder'`], ['delay edited', 'delay_seconds = 1800'],
    ['text edited', `actions = '[{"type":"send_message","text":"Salam, still interested?"}]'::jsonb`],
    ['example flag cleared', 'is_example = false'], ['activated (flag cleared)', 'is_example = false, is_active = true'],
    ['attempts changed', 'max_attempts = 2'], ['re-arm turned on', 'rearm_after_reply = true'], ['conditions added', `conditions = '{"x":1}'::jsonb`],
    ['manual task turned off', 'manual_task_when_blocked = false'],
  ]) await blockCase(`C rules: ${label}`, R(set))
  await blockCase('C rules: bound to a product', async (X) => {
    const p = (await one(`insert into products (account_id, code, name, price) values ($1,'dryp','p',1) returning id`, [X.acct])).id
    await R(`product_id = '${p}'`)(X)
  })
  await blockCase('C rules: one rule deleted', (X) => q(`delete from followup_rules where id = (select id from followup_rules where account_id=$1 limit 1)`, [X.acct]))
  await blockCase('C rules: a fourth rule added', (X) => q(`insert into followup_rules (account_id, name, trigger_stage, delay_seconds, actions) values ($1,'mine','interested',3600,'[{"type":"send_message","text":"hello"}]')`, [X.acct]))
  await blockCase('C rules: all rules deleted (settings only)', (X) => q(`delete from followup_rules where account_id=$1`, [X.acct]))
  await blockCase('C rules: a later no-op re-save (updated_at moved)', (X) => q(`update followup_rules set updated_at = updated_at + interval '1 second' where account_id=$1 and trigger_stage='preview_sent'`, [X.acct]), { trigger: 'followup_rules' })
  await blockCase('C rules: seeded in a different transaction than the settings (created_at differs)', (X) => q(`update followup_rules set created_at = created_at - interval '1 day', updated_at = updated_at - interval '1 day' where account_id=$1`, [X.acct]), { trigger: 'followup_rules' })
  await blockCase('C rules: wrong stage', (X) => q(`update followup_rules set trigger_stage='interested' where account_id=$1 and trigger_stage='preview_sent'`, [X.acct]))

  // ======================= D. business data protection =======================
  const mkContact = async (X) => (await one(`insert into contacts (user_id, account_id, phone, name) values ($1,$2,'2127'||lpad((random()*99999999)::int::text,8,'0'),'dry') returning id`, [X.uid, X.acct])).id
  const mkDeal = async (X) => {
    const p = (await one(`insert into pipelines (user_id, account_id, name) values ($1,$2,'dry') returning id`, [X.uid, X.acct])).id
    const s = (await one(`insert into pipeline_stages (pipeline_id, name) values ($1,'dry') returning id`, [p])).id
    return (await one(`insert into deals (user_id, pipeline_id, stage_id, title, account_id) values ($1,$2,$3,'dry',$4) returning id`, [X.uid, p, s, X.acct])).id
  }
  const rows = {
    messaging_quota: (X) => q(`insert into messaging_quota (phone_number_id, period_start, account_id) values ('dry080-p','2026-12-01',$1)`, [X.acct]),
    messaging_usage_snapshots: (X) => q(`insert into messaging_usage_snapshots (phone_number_id, period_start, pricing_type, pricing_category, account_id, volume, fetched_at) values ('dry080-p','2026-12-01','FREE_CUSTOMER_SERVICE','SERVICE',$1,1,now())`, [X.acct]),
    ctwa_windows: async (X) => q(`insert into ctwa_windows (account_id, contact_id, inbound_at, expires_at) values ($1,$2,now(), now() + interval '1 day')`, [X.acct, await mkContact(X)]),
    followup_jobs: async (X) => q(`insert into followup_jobs (account_id, deal_id, contact_id, arm_stage, arm_key, rule_snapshot, run_at) values ($1,$2,$3,'preview_sent','dry080',$4,now() + interval '1 day')`, [X.acct, await mkDeal(X), await mkContact(X), JSON.stringify({ name: 'x' })]),
    followup_events: (X) => q(`insert into followup_events (account_id, event_type, actor_type) values ($1,'dry080','system')`, [X.acct]),
    followup_tasks: async (X) => q(`insert into followup_tasks (account_id, contact_id, reason) values ($1,$2,'dry080')`, [X.acct, await mkContact(X)]),
    contact_followup_optouts: async (X) => q(`insert into contact_followup_optouts (account_id, contact_id, source) values ($1,$2,'manual')`, [X.acct, await mkContact(X)]),
    products: (X) => q(`insert into products (account_id, code, name, price) values ($1,'dry','p',1)`, [X.acct]),
    payment_methods: (X) => q(`insert into payment_methods (account_id, code, label, instructions) values ($1,'dry','l','i')`, [X.acct]),
    outbound_audit: (X) => q(`insert into outbound_audit (account_id, phone_number_id, origin, decision) values ($1,'dry080-p','flow','blocked')`, [X.acct]),
    order_events: async (X) => q(`insert into order_events (account_id, deal_id, event_type, actor_type) values ($1,$2,'created','system')`, [X.acct, await mkDeal(X)]),
    contacts: (X) => mkContact(X), deals: (X) => mkDeal(X),
  }
  // Integrated: an otherwise untouched seeded account that owns one row of the table must be refused.
  for (const [t, make] of Object.entries(rows)) {
    await sp(async () => {
      const X = await mkUser(); await seed(X.acct)
      let fixtureError = null
      try { await c.query('SAVEPOINT f'); await make(X); await c.query('RELEASE SAVEPOINT f') } catch (e) { await c.query('ROLLBACK TO SAVEPOINT f'); fixtureError = e.message }
      if (fixtureError) { check(`D ${t}: fixture row could be created`, false, fixtureError.slice(0, 120)); return }
      const hash = await mkInvite(Y.acct)
      const r = await redeem(X.uid, hash)
      check(`D ${t}: a seeded account with one such row is refused and keeps its data`, BLOCK(r) && (await exists(X.acct)) && (await one(`select count(*)::int n from ${t} where account_id = $1`, [X.acct])).n >= 1, r.ok ? 'REDEEMED' : `${r.code} ${r.msg}`)
    })
  }
  // Isolated: a probe copy of the candidate whose data check consists of ONLY that table's line,
  // so a guard that did nothing could not hide behind the parent rows (contacts, deals).
  const lineOf = (t) => new RegExp(`UNION ALL SELECT 1 FROM ${t} WHERE account_id = v_old_account_id[^\\n]*`).exec(MIG)?.[0].replace('UNION ALL ', '')
  const probeSql = (t) => MIG.replace('FUNCTION public.redeem_invitation(', 'FUNCTION public.redeem_invitation_probe(')
    .replace(/SELECT EXISTS \(\n    SELECT 1 FROM contacts[\s\S]*?\n    LIMIT 1\n  \) INTO v_has_data;/, `SELECT EXISTS (${lineOf(t)} LIMIT 1) INTO v_has_data;`)
  for (const t of N9.filter((x) => rows[x])) {
    await sp(async () => {
      check(`D probe ${t}: the candidate has exactly one guard line for it`, !!lineOf(t))
      await c.query(probeSql(t))
      for (const withRow of [true, false]) {
        await sp(async () => {
          const X = await mkUser(); await seed(X.acct)
          if (withRow) await rows[t](X)
          const hash = await mkInvite(Y.acct)
          await as(X.uid)
          const r = await tryCall(`select public.redeem_invitation_probe($1) r`, [hash], 'authenticated')
          // followup_settings / followup_rules are exempt while the seed is untouched: the control passes, a row of any other table blocks.
          const exemptWhenSeed = t === 'followup_settings' || t === 'followup_rules'
          const expectBlock = withRow && !exemptWhenSeed
          check(`D probe ${t} ${withRow ? 'with a row' : 'without a row'}: ${expectBlock ? 'refused' : 'accepted'}`, expectBlock ? BLOCK(r) : r.ok, r.ok ? 'REDEEMED' : `${r.code} ${r.msg}`)
        })
      }
    })
  }

  // ======================= E. permissions and the pre-existing behaviour =======================
  await sp(async () => {
    const X = await mkUser(); const hash = await mkInvite(Y.acct)
    await q(`select set_config('request.jwt.claim.sub', '', true), set_config('request.jwt.claims', '', true)`)
    const r = await tryCall(`select public.redeem_invitation($1)`, [hash], 'authenticated')
    check('E no auth.uid(): Unauthorized (42501)', !r.ok && r.code === '42501', `${r.code} ${r.msg}`)
    const a = await tryCall(`select public.redeem_invitation($1)`, [hash], 'anon')
    check('E role anon cannot redeem (permission denied or Unauthorized; ACL unchanged by the candidate)', !a.ok && ['42501'].includes(a.code), `${a.code} ${a.msg}`)
    check('E the invitation is still unused afterwards', (await one(`select accepted_at is null a from account_invitations where token_hash=$1`, [hash])).a && (await exists(X.acct)))
  })
  const expectErr = async (name, uid, hash, code, re) => { const r = await redeem(uid, hash); check(name, !r.ok && r.code === code && re.test(r.msg), `${r.code} ${r.msg}`) }
  await sp(async () => { const X = await mkUser(); await expectErr('E unknown token: not found (22023)', X.uid, 'nope', '22023', /not found/) })
  await sp(async () => { const X = await mkUser(); await expectErr('E expired invitation (22023)', X.uid, await mkInvite(Y.acct, `now() - interval '1 minute'`), '22023', /expired/) })
  await sp(async () => {
    const X = await mkUser(); const h = await mkInvite(Y.acct)
    await q(`update account_invitations set accepted_at = now() where token_hash=$1`, [h])
    await expectErr('E already redeemed (22023)', X.uid, h, '22023', /already been redeemed/)
  })
  await sp(async () => { await expectErr('E caller already in the inviting account (23505)', Y.uid, await mkInvite(Y.acct), '23505', /already a member/) })
  await sp(async () => {
    const X = await mkUser(); const M = await mkUser()
    await q(`update profiles set account_id=$1 where user_id=$2`, [X.acct, M.uid])
    await expectErr('E account with another member (23505)', X.uid, await mkInvite(Y.acct), '23505', /other members/)
  })
  await sp(async () => {
    const X = await mkUser()
    await q(`update profiles set account_id = $1 where user_id = $2`, [Z.acct, X.uid]) // X now sits in Z's account, which Z owns
    await expectErr('E caller is not the owner of their account (23505)', X.uid, await mkInvite(Y.acct), '23505', /shared account/)
  })
  await sp(async () => {
    const X = await mkUser(); const h = await mkInvite(Y.acct)
    await q(`delete from profiles where user_id=$1`, [X.uid])
    await expectErr('E caller without a profile (42501)', X.uid, h, '42501', /no profile/)
  })

  console.log(`\n${pass} passed, ${fails.length} failed (before rollback)`)
} catch (e) {
  check('script ran to the end without an unexpected error', false, String(e.stack || e).slice(0, 400))
} finally {
  await c.query('ROLLBACK').catch(() => {})
}
await c.end()

// ======================= independent rollback verification (NEW connection) =======================
const v = await connect()
const after = await snapshot(v)
const probe = (await v.query(`select count(*)::int n from pg_proc where proname = 'redeem_invitation_probe'`)).rows[0].n
const def = (await v.query(`select pg_get_functiondef(oid) d from pg_proc where proname='redeem_invitation' and pronamespace='public'::regnamespace`)).rows[0].d
await v.end()
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
check('R rollback: every public table has the same row count as before', same(before.counts, after.counts), Object.keys(before.counts).filter((k) => before.counts[k] !== after.counts[k]).join(','))
check('R rollback: all function definitions and ACLs identical to before', same(before.fns, after.fns))
check('R rollback: triggers identical (none left disabled)', same(before.trig, after.trig))
check('R rollback: applied migrations unchanged (latest 079, 080 absent)', same(before.mig, after.mig) && !after.mig.includes('080'))
check('R rollback: redeem_invitation is the old definition, no probe function, no fixture users', !def.includes('v_seed_only') && probe === 0 && after.fixtures === 0 && after.counts['auth.users'] === before.counts['auth.users'])

console.log(`\nTOTAL ${pass} passed, ${fails.length} failed`)
if (fails.length) { console.log('FAILURES:\n' + fails.map((f) => ' - ' + f).join('\n')); process.exit(1) }

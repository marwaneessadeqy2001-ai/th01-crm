import { spawnSync } from 'node:child_process'
import { devConfig, assertNotProd, REPO } from './db.mjs'
assertNotProd()
const c = devConfig()
const url = `postgresql://${encodeURIComponent(c.user)}:${encodeURIComponent(c.password)}@${c.host}:5432/postgres`
const args = ['supabase', 'db', 'push', '--db-url', url, ...process.argv.slice(2)]
const r = spawnSync('npx', args, { cwd: REPO, encoding: 'utf8', shell: true })
const scrub = (t) => String(t).split(c.password).join('***').split(encodeURIComponent(c.password)).join('***')
console.log(scrub(r.stdout).slice(-2500)); console.log(scrub(r.stderr).slice(-1500)); process.exit(r.status ?? 1)

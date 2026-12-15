// Dev-only DB helper for the Phase 5.3 checks. Reads the DEV connection details from the
// gitignored files .env.dev.secrets and .env.local; never prints them. Refuses to run when
// the dev project equals the production project (.env.production.backup).
import fs from 'node:fs'
import pg from 'pg'

import path from 'node:path'
import { fileURLToPath } from 'node:url'
export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
function readEnv(file) {
  const out = {}
  for (const line of fs.readFileSync(`${REPO}/${file}`, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
    if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
  }
  return out
}
export function devConfig() {
  const a = readEnv('.env.dev.secrets')
  const b = readEnv('.env.local')
  const ref = new URL(b.NEXT_PUBLIC_SUPABASE_URL).hostname.split('.')[0]
  return {
    host: a.SUPABASE_DEV_POOLER_HOST,
    port: 5432,
    user: `postgres.${ref}`,
    password: a.SUPABASE_DEV_DB_PASSWORD,
    database: 'postgres',
    ssl: { rejectUnauthorized: false },
    ref,
  }
}
export async function connect() {
  const { ref, ...cfg } = devConfig()
  const c = new pg.Client(cfg)
  await c.connect()
  return c
}

// Hard stop if the dev ref equals the production ref.
export function assertNotProd() {
  const dev = new URL(readEnv('.env.local').NEXT_PUBLIC_SUPABASE_URL).hostname.split('.')[0]
  const prod = new URL(readEnv('.env.production.backup').NEXT_PUBLIC_SUPABASE_URL).hostname.split('.')[0]
  if (dev === prod) throw new Error('REFUSING: dev ref equals production ref')
}

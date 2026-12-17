import crypto from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>

const h = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  rpcCalls: [] as { fn: string; args: Row }[],
  afterCallbacks: [] as (() => Promise<void> | void)[],
}))

function makeQuery(table: string) {
  const rows = (h.tables[table] ??= [])
  const filters: ((r: Row) => boolean)[] = []
  const q = {
    select: () => q,
    eq: (c: string, v: unknown) => { filters.push((r) => r[c] === v); return q },
    in: (c: string, vs: unknown[]) => { filters.push((r) => vs.includes(r[c])); return q },
    maybeSingle: async () => ({ data: rows.find((r) => filters.every((f) => f(r))) ?? null, error: null }),
    then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: rows.filter((r) => filters.every((f) => f(r))), error: null }).then(resolve),
  }
  return q
}

vi.mock('next/server', () => ({
  after: (cb: () => Promise<void> | void) => { h.afterCallbacks.push(cb) },
  NextResponse: { json: (body: unknown, init?: { status?: number }) => ({ body, ...init }) },
}))
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: makeQuery,
    rpc: async (fn: string, args: Row) => { h.rpcCalls.push({ fn, args }); return { data: true, error: null } },
  }),
}))
vi.mock('@/lib/automations/engine', () => ({ runAutomationsForTrigger: vi.fn(), resumeAwaitingReply: vi.fn() }))
vi.mock('@/lib/flows/engine', () => ({ dispatchInboundToFlows: vi.fn() }))
vi.mock('@/lib/ai/auto-reply', () => ({ dispatchInboundToAiReply: vi.fn() }))
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: vi.fn() }))

import { encrypt } from '@/lib/whatsapp/encryption'
import { forgetRejectedAppSecrets } from '@/lib/whatsapp/app-binding'
import { POST } from './route'

const SECRET = 'first-app-secret'
const ok = (body: Row) => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }))
const metaOk = (url: string) =>
  new URL(url).pathname.endsWith('/app') ? ok({ id: '1001' }) : ok({ data: { app_id: '1001', is_valid: true } })

const entry = (phoneNumberId: string, prefs: Row[]): Row => ({
  id: 'waba-1',
  changes: [{ field: 'user_preferences', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId }, user_preferences: prefs } }],
})
const stop = { wa_id: '212611223344', category: 'marketing_messages', value: 'stop', detail: 'x', timestamp: '1' }

async function deliver(secret: string, e: Row) {
  const body = JSON.stringify({ entry: [e] })
  const signature = crypto.createHmac('sha256', secret).update(body).digest('hex')
  const response = await POST(new Request('http://localhost/api/whatsapp/webhook', {
    method: 'POST', headers: { 'x-hub-signature-256': `sha256=${signature}` }, body,
  }))
  for (const cb of h.afterCallbacks.splice(0)) await cb()
  return response
}

describe('user_preferences webhook', () => {
  beforeEach(() => {
    vi.stubEnv('META_APP_SECRET', SECRET)
    for (const level of ['error', 'warn', 'info'] as const) vi.spyOn(console, level).mockImplementation(() => {})
    h.afterCallbacks.length = 0
    h.rpcCalls.length = 0
    forgetRejectedAppSecrets()
    vi.stubGlobal('fetch', vi.fn(metaOk))
    h.tables = {
      whatsapp_config: [{ id: 'cfg-1', account_id: 'acc-1', user_id: 'u1', phone_number_id: 'pn-1', waba_id: 'waba-1', access_token: encrypt('first-token'), registered_at: null }],
      contacts: [
        { id: 'c1', account_id: 'acc-1', phone: '+212611223344', phone_normalized: '212611223344' },
        { id: 'c-other', account_id: 'acc-2', phone: '+212611223344', phone_normalized: '212611223344' },
      ],
    }
  })
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('records an opt-out for the signed phone number\'s account only', async () => {
    await deliver(SECRET, entry('pn-1', [stop]))
    expect(h.rpcCalls).toEqual([{ fn: 'followup_opt_out_set', args: { p_account: 'acc-1', p_contact: 'c1', p_source: 'meta_user_preferences', p_role: 'system', p_actor_id: null } }])
  })

  it('a resume changes nothing', async () => {
    await deliver(SECRET, entry('pn-1', [{ ...stop, value: 'resume' }]))
    expect(h.rpcCalls).toEqual([])
  })

  it('a wrongly signed delivery, or an unknown phone number, records nothing', async () => {
    await deliver('some-other-secret', entry('pn-1', [stop]))
    await deliver(SECRET, entry('pn-unknown', [stop]))
    expect(h.rpcCalls).toEqual([])
  })
})

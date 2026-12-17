import crypto from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>

const h = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  rpcCalls: [] as { fn: string; args: Row }[],
  /** number of upcoming queries per table / opt-out rpc calls that fail with a returned error */
  queryErrors: {} as Record<string, number>,
  rpcErrors: 0,
  onRpc: null as null | (() => void),
  afterCallbacks: [] as (() => Promise<void> | void)[],
}))

function makeQuery(table: string) {
  const rows = (h.tables[table] ??= [])
  const failing = () => {
    if ((h.queryErrors[table] ?? 0) > 0) { h.queryErrors[table]--; return true }
    return false
  }
  const filters: ((r: Row) => boolean)[] = []
  const q = {
    select: () => q,
    eq: (c: string, v: unknown) => { filters.push((r) => r[c] === v); return q },
    in: (c: string, vs: unknown[]) => { filters.push((r) => vs.includes(r[c])); return q },
    maybeSingle: async () => (failing() ? { data: null, error: { message: 'db down' } } : { data: rows.find((r) => filters.every((f) => f(r))) ?? null, error: null }),
    then: (resolve: (v: unknown) => unknown) => Promise.resolve(failing() ? { data: null, error: { message: 'db down' } } : { data: rows.filter((r) => filters.every((f) => f(r))), error: null }).then(resolve),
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
    rpc: async (fn: string, args: Row) => {
      h.rpcCalls.push({ fn, args })
      h.onRpc?.()
      if (h.rpcErrors > 0) { h.rpcErrors--; return { data: null, error: { message: 'write failed' } } }
      return { data: true, error: null }
    },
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
    h.queryErrors = {}
    h.rpcErrors = 0
    h.onRpc = null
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

  const status = (r: unknown) => (r as { status?: number }).status ?? 200

  it('T-015: a transient write failure is retried inside the request and answered 200, one opt-out', async () => {
    h.rpcErrors = 1
    const r = await deliver(SECRET, entry('pn-1', [stop]))
    expect(status(r)).toBe(200)
    expect(h.rpcCalls.map((c) => c.args.p_contact)).toEqual(['c1', 'c1']) // same idempotent call twice
  })

  it('T-015: a write that keeps failing answers 503 so Meta redelivers; the redelivery then succeeds without duplicates', async () => {
    h.rpcErrors = 3
    expect(status(await deliver(SECRET, entry('pn-1', [stop])))).toBe(503)
    expect(h.rpcCalls).toHaveLength(3)
    h.rpcCalls.length = 0
    expect(status(await deliver(SECRET, entry('pn-1', [stop])))).toBe(200) // redelivery
    expect(h.rpcCalls).toHaveLength(1)
  })

  it('T-015: a contact lookup that keeps failing is a 503, never "unmatched" and never a silent 200', async () => {
    h.queryErrors.contacts = 99
    expect(status(await deliver(SECRET, entry('pn-1', [stop])))).toBe(503)
    expect(h.rpcCalls).toEqual([])
  })

  it('T-015: a failing account lookup is a 503, while a genuinely unknown phone number stays a 200', async () => {
    h.queryErrors.whatsapp_config = 1
    expect(status(await deliver(SECRET, entry('pn-1', [stop])))).toBe(503)
    expect(status(await deliver(SECRET, entry('pn-unknown', [stop])))).toBe(200)
    expect(h.rpcCalls).toEqual([])
  })

  it('T-015: a truly unmatched contact is a 200 (nothing to retry)', async () => {
    expect(status(await deliver(SECRET, entry('pn-1', [{ ...stop, wa_id: '212699999999' }])))).toBe(200)
    expect(h.rpcCalls).toEqual([])
  })

  describe('T-015 app binding (two Meta apps configured)', () => {
    const SECOND = 'second-app-secret'
    const meta = (mode: 'owner' | 'wrong' | 'down') => vi.fn((url: string) => {
      if (mode === 'down') return Promise.reject(new Error('network'))
      const path = new URL(url).pathname
      if (path.endsWith('/app')) return ok({ id: '1002' })
      return mode === 'wrong'
        ? Promise.resolve(new Response(JSON.stringify({ error: { code: 190, message: 'Invalid OAuth access token' } }), { status: 401 }))
        : ok({ data: { app_id: '1002', is_valid: true } })
    })
    beforeEach(() => { vi.stubEnv('META_APP_SECRET', `${SECRET},${SECOND}`) })

    it('ownership that cannot be verified right now is a 503, and the later redelivery records the opt-out', async () => {
      vi.stubGlobal('fetch', meta('down'))
      expect(status(await deliver(SECOND, entry('pn-1', [stop])))).toBe(503)
      expect(h.rpcCalls).toEqual([])
      forgetRejectedAppSecrets()
      vi.stubGlobal('fetch', meta('owner'))
      expect(status(await deliver(SECOND, entry('pn-1', [stop])))).toBe(200)
      expect(h.rpcCalls).toHaveLength(1)
    })

    it('a CONFIRMED wrong app stays final: 200, nothing recorded, no retry', async () => {
      vi.stubGlobal('fetch', meta('wrong'))
      expect(status(await deliver(SECOND, entry('pn-1', [stop])))).toBe(200)
      expect(h.rpcCalls).toEqual([])
    })

    it('a bad signature is still rejected before any of this (401, nothing recorded)', async () => {
      vi.stubGlobal('fetch', meta('owner'))
      expect(status(await deliver('not-a-configured-secret', entry('pn-1', [stop])))).toBe(401)
      expect(h.rpcCalls).toEqual([])
    })
  })

  it('T-015: one shared budget: once it is spent in an earlier change, later changes are not started and the answer is 503', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      h.onRpc = () => vi.setSystemTime(Date.now() + 60_000) // the first write "takes" a minute
      const second = { ...stop, wa_id: '212622334455' }
      h.tables.contacts.push({ id: 'c2', account_id: 'acc-1', phone: '+212622334455', phone_normalized: '212622334455' })
      const body = { id: 'waba-1', changes: [entry('pn-1', [stop]).changes, entry('pn-1', [second]).changes].flat() }
      expect(status(await deliver(SECRET, body))).toBe(503)
      expect(h.rpcCalls.map((c) => c.args.p_contact)).toEqual(['c1']) // the second change never started
    } finally {
      vi.useRealTimers()
    }
  })
})


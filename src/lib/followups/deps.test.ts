import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClaimedJob } from './core'

const replayMock = vi.fn()
const persistBotMessage = vi.fn()
vi.mock('@/lib/whatsapp/message-status-sync', () => ({ replayPendingMessageStatuses: (...a: unknown[]) => replayMock(...a) }))
vi.mock('@/lib/whatsapp/engine-send', () => ({
  resolveEngineRecipient: async () => ({ contact: { id: 'c1' }, sendTarget: { target: '2127', isPhone: true } }),
  sendWithPhoneVariants: async () => 'wamid.x',
  persistBotMessage: (...a: unknown[]) => persistBotMessage(...a),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'token' }))
vi.mock('@/lib/whatsapp/meta-api', () => ({ sendTextMessage: async () => ({ messageId: 'wamid.x' }) }))
vi.mock('@/lib/automations/admin-client', () => ({ supabaseAdmin: () => ({}) }))

import { productionDeps } from './deps'

const job: ClaimedJob = {
  job_id: 'j1', account_id: 'a1', deal_id: 'd1', contact_id: 'c1', conversation_id: 'v1',
  phone_number_id: 'p1', cost_class: 'free', deadline_at: '2030-01-01T00:00:00Z', attempt: 1, actions: [],
}

// A db where the existing-row lookup and the config read are scripted.
function db(existing: unknown[]) {
  return {
    from: (table: string) => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'eq']) q[m] = () => q
      q.single = async () => ({ data: { access_token: 'x', phone_number_id: 'p1' }, error: null })
      q.limit = async () => ({ data: table === 'messages' ? existing : [], error: null })
      return q
    },
  } as never
}

beforeEach(() => { replayMock.mockReset(); persistBotMessage.mockReset() })

describe('productionDeps: replay and persist', () => {
  it('replay throws when the replay was incomplete, so the runner retries it', async () => {
    replayMock.mockResolvedValue({ advanced: [], pending: 1, failures: ['early status lookup'] })
    const p = await productionDeps(db([])).prepareSend(job, 'hi')
    await expect(p.replay('wamid.x')).rejects.toThrow('replay incomplete: early status lookup')
    expect(replayMock).toHaveBeenCalledWith(expect.anything(), 'a1', 'wamid.x')
  })

  it('replay succeeds with nothing parked and with an applied status', async () => {
    const p = await productionDeps(db([])).prepareSend(job, 'hi')
    replayMock.mockResolvedValueOnce({ advanced: [], pending: 0, failures: [] })
    await expect(p.replay('wamid.x')).resolves.toBeUndefined()
    replayMock.mockResolvedValueOnce({ advanced: [{ id: 'm' }], pending: 1, failures: [] })
    await expect(p.replay('wamid.x')).resolves.toBeUndefined()
  })

  it('persist inserts the row once; when it already exists (a retry after a lost reply) it does nothing', async () => {
    const fresh = await productionDeps(db([])).prepareSend(job, 'hi')
    await fresh.persist('wamid.x')
    expect(persistBotMessage).toHaveBeenCalledTimes(1)
    expect(persistBotMessage.mock.calls[0][1]).toMatchObject({ accountId: 'a1', conversationId: 'v1', row: { message_id: 'wamid.x', status: 'sent', content_text: 'hi' } })

    persistBotMessage.mockClear()
    const again = await productionDeps(db([{ id: 'm1' }])).prepareSend(job, 'hi')
    await again.persist('wamid.x')
    expect(persistBotMessage).not.toHaveBeenCalled()
  })
})

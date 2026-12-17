import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { ORDER_STAGES } from '@/lib/commerce/orders'
import { applyOrderStageStep, isAutomationOrderStage, OrderStageStepError } from './order-stage'

const base = { accountId: 'a1', contactId: 'c1', conversationId: 'v1', stage: 'preview_sent', productId: 'p1', idempotencyKey: 'k' }
const dbWith = (result: { data?: unknown; error?: { message: string } | null }) => {
  const rpc = vi.fn(async () => ({ data: result.data ?? null, error: result.error ?? null }))
  return { db: { rpc } as unknown as SupabaseClient, rpc }
}

describe('applyOrderStageStep', () => {
  it('calls order_write as a flow actor with the account, contact, product and key', async () => {
    const { db, rpc } = dbWith({ data: { changed: true, stage: 'preview_sent' } })
    expect(await applyOrderStageStep(db, base)).toBe('order stage set to preview_sent')
    expect(rpc).toHaveBeenCalledWith('order_write', expect.objectContaining({
      p_account_id: 'a1', p_contact_id: 'c1', p_product_id: 'p1', p_stage: 'preview_sent',
      p_actor_type: 'flow', p_actor_id: null, p_conversation_id: 'v1', p_key: 'k', p_deal_id: null,
    }))
  })

  it('allows the stages up to proof_received', async () => {
    for (const stage of ['interested', 'preview_sent', 'purchase_intent', 'payment_info_sent', 'proof_received']) {
      const { db, rpc } = dbWith({ data: { changed: true } })
      await applyOrderStageStep(db, { ...base, stage })
      expect(rpc).toHaveBeenCalledTimes(1)
    }
  })

  it('never reaches the database for a stage past proof_received or an unknown one', async () => {
    for (const stage of ['paid', 'preparing', 'delivered', 'cancelled', 'refunded', '', undefined, 5]) {
      const { db, rpc } = dbWith({ data: { changed: true } })
      await expect(applyOrderStageStep(db, { ...base, stage })).rejects.toMatchObject({ code: 'stage_not_allowed' })
      expect(rpc).not.toHaveBeenCalled()
    }
  })

  it('the allowed set is exactly the stages up to proof_received', () => {
    const allowed = ORDER_STAGES.filter(isAutomationOrderStage)
    expect(allowed).toEqual(ORDER_STAGES.slice(0, ORDER_STAGES.indexOf('proof_received') + 1))
  })

  it('needs a product', async () => {
    const { db, rpc } = dbWith({ data: {} })
    for (const productId of ['', undefined, null, 3]) {
      await expect(applyOrderStageStep(db, { ...base, productId })).rejects.toMatchObject({ code: 'product_required' })
    }
    expect(rpc).not.toHaveBeenCalled()
  })

  it('reports the database refusing (a bot past its cap, an order outside the account) as an error', async () => {
    const { db } = dbWith({ error: { message: 'only a person can set paid' } })
    await expect(applyOrderStageStep(db, base)).rejects.toBeInstanceOf(OrderStageStepError)
    await expect(applyOrderStageStep(db, base)).rejects.toMatchObject({ code: 'rpc_failed' })
  })

  it('a replayed step is a no-op; an order already further along is unchanged', async () => {
    expect(await applyOrderStageStep(dbWith({ data: { changed: false, duplicate: true } }).db, base)).toMatch(/already recorded/)
    expect(await applyOrderStageStep(dbWith({ data: { changed: false, stage: 'paid' } }).db, base)).toBe('order stage unchanged (paid)')
  })
})

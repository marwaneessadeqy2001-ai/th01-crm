import type { SupabaseClient } from '@supabase/supabase-js'
import { AUTOMATION_ORDER_STAGES, type AutomationOrderStage } from '@/lib/commerce/orders'

export interface OrderStageStepInput {
  accountId: string
  contactId: string
  conversationId: string | null
  stage: unknown
  productId: unknown
  /** Same run + step gives the same key, so a replayed step cannot write twice. */
  idempotencyKey: string | null
}

export class OrderStageStepError extends Error {
  constructor(readonly code: 'stage_not_allowed' | 'product_required' | 'rpc_failed', message: string) {
    super(message)
  }
}

export const isAutomationOrderStage = (v: unknown): v is AutomationOrderStage =>
  typeof v === 'string' && (AUTOMATION_ORDER_STAGES as readonly string[]).includes(v)

/**
 * Automation step "Set order stage": order_write (migration 076) with actor type `flow`. A bot
 * can never go past proof_received: refused here BEFORE any call, and again by order_write itself.
 * Paid, preparing, delivered and cancelled stay a person's decision. The database also stops a bot
 * from moving an order backwards, so a late step cannot undo what staff did.
 */
export async function applyOrderStageStep(db: SupabaseClient, input: OrderStageStepInput): Promise<string> {
  if (!isAutomationOrderStage(input.stage)) {
    throw new OrderStageStepError('stage_not_allowed', `stage ${String(input.stage)} cannot be set by an automation`)
  }
  if (typeof input.productId !== 'string' || !input.productId) {
    throw new OrderStageStepError('product_required', 'set_order_stage needs a product')
  }
  const { data, error } = await db.rpc('order_write', {
    p_account_id: input.accountId,
    p_contact_id: input.contactId,
    p_product_id: input.productId,
    p_stage: input.stage,
    p_actor_type: 'flow',
    p_actor_id: null,
    p_conversation_id: input.conversationId,
    p_payment_method_id: null,
    p_quote: null,
    p_source: { via: 'automation' },
    p_key: input.idempotencyKey,
    p_deal_id: null,
    p_expected_stage: null,
  })
  if (error) throw new OrderStageStepError('rpc_failed', `order_write failed: ${error.message}`)
  const r = (data ?? {}) as { changed?: boolean; duplicate?: boolean; stage?: string }
  if (r.duplicate) return 'order stage already recorded for this run'
  if (r.changed) return `order stage set to ${input.stage}`
  return `order stage unchanged (${r.stage ?? 'already at or past ' + input.stage})`
}

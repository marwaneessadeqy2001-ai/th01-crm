/**
 * Orders are deals with a product. The database owns the rules
 * (migration 076); this file names the stages for the app.
 */

export const ORDER_STAGES = [
  'interested',
  'preview_sent',
  'purchase_intent',
  'payment_info_sent',
  'proof_received',
  'paid',
  'preparing',
  'delivered',
  'cancelled',
] as const

export type OrderStage = (typeof ORDER_STAGES)[number]

/** What an automation step may set: up to proof_received. The database enforces the same cap. */
export const AUTOMATION_ORDER_STAGES = ORDER_STAGES.slice(0, ORDER_STAGES.indexOf('proof_received') + 1) as readonly OrderStage[]

export type AutomationOrderStage = OrderStage

/** Stages a flow step can be set to record. Later ones need a person. */
export const FLOW_ORDER_STAGES = ['preview_sent', 'purchase_intent', 'payment_info_sent'] as const

export type FlowOrderStage = (typeof FLOW_ORDER_STAGES)[number]

/** Stages that staff confirm before they are applied. */
export const CONFIRM_STAGES: readonly OrderStage[] = ['paid', 'delivered', 'cancelled']

export function isClosed(stage: OrderStage): boolean {
  return stage === 'delivered' || stage === 'cancelled'
}

/** What a person can move an order to from where it is. */
export function allowedStages(stage: OrderStage, paid: boolean): OrderStage[] {
  if (isClosed(stage)) return []
  return ORDER_STAGES.filter(
    (s) => s !== stage && (paid || (s !== 'preparing' && s !== 'delivered')),
  )
}

const PAYMENT_REF = /\{\{\s*payment\.([a-z0-9_]+)\s*\}\}/

/**
 * What sending a step means for the customer's order. A message carrying
 * payment details counts without any configuration.
 */
export function orderStep(config: unknown): { stage: FlowOrderStage; paymentCode: string | null } | null {
  const paymentCode = PAYMENT_REF.exec(JSON.stringify(config ?? {}))?.[1] ?? null
  const chosen = (config as { order_stage?: unknown } | null)?.order_stage
  const stage = FLOW_ORDER_STAGES.find((s) => s === chosen)
  if (stage) return { stage, paymentCode }
  return paymentCode ? { stage: 'payment_info_sent', paymentCode } : null
}

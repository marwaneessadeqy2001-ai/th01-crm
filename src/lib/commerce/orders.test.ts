import { describe, expect, it } from 'vitest'
import { allowedStages, orderStep } from './orders'

describe('orderStep', () => {
  it('treats a payment reference as payment instructions', () => {
    expect(orderStep({ text: 'Pay: {{ payment.cih }}' })).toEqual({ stage: 'payment_info_sent', paymentCode: 'cih' })
  })

  it('never lets a step confirm payment', () => {
    for (const stage of ['proof_received', 'paid', 'preparing', 'delivered', 'cancelled']) {
      expect(orderStep({ text: 'x', order_stage: stage })).toBeNull()
    }
  })

  it('ignores ordinary messages', () => {
    expect(orderStep({ text: '{{product.price}}' })).toBeNull()
  })
})

describe('allowedStages', () => {
  it('offers preparation and delivery only once paid', () => {
    expect(allowedStages('proof_received', false)).not.toContain('delivered')
    expect(allowedStages('paid', true)).toContain('delivered')
  })

  it('offers nothing on a closed order', () => {
    expect(allowedStages('delivered', true)).toEqual([])
    expect(allowedStages('cancelled', false)).toEqual([])
  })
})

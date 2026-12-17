import { describe, expect, it } from 'vitest'
import { MetaApiError } from '@/lib/whatsapp/meta-api'
import { OutboundBlockedError } from '@/lib/whatsapp/outbound-guard'
import { classifySendError, parseActions, renderText, SendTimeoutError, withTimeout } from './core'

describe('parseActions', () => {
  it('keeps valid actions, drops malformed and unknown ones', () => {
    expect(parseActions([
      { type: 'send_message', text: 'Bonjour' },
      { type: 'send_message', text: '   ' },
      { type: 'send_template', name: 'paid' },
      { type: 'add_tag', tag_id: 't1' },
      { type: 'add_tag' },
      null,
      { type: 'create_task' },
    ])).toEqual([
      { type: 'send_message', text: 'Bonjour' },
      { type: 'add_tag', tag_id: 't1' },
      { type: 'create_task', reason: undefined },
    ])
    expect(parseActions('nope')).toEqual([])
  })
})

describe('renderText', () => {
  const values = { 'product.name': 'Pack EPS', 'contact.first_name': 'Sara' }
  it('fills known placeholders', () => {
    expect(renderText('Salut {{ contact.first_name }}, {{product.name}} ?', values)).toBe('Salut Sara, Pack EPS ?')
  })
  it.each([
    ['unknown key', 'Hi {{order.total}}'],
    ['empty value', 'Hi {{contact.name}}'],
  ])('refuses to send with an unresolved placeholder (%s)', (_n, text) => {
    expect(renderText(text, { ...values, 'contact.name': '  ' })).toBeNull()
  })
  it('refuses an empty result', () => expect(renderText('   ', values)).toBeNull())
})

describe('classifySendError', () => {
  const meta = (httpStatus: number, code: number | null = 131030) => new MetaApiError('x', { httpStatus, code })
  it('guard refusals are blocked, with the reason', () => {
    expect(classifySendError(new OutboundBlockedError('kill_switch'))).toEqual({ outcome: 'blocked', reason: 'kill_switch' })
  })
  it('definite Meta client errors are rejected', () => {
    expect(classifySendError(meta(400))).toEqual({ outcome: 'rejected', reason: 'rejected_by_meta', errorCode: 131030 })
    expect(classifySendError(meta(429, 80007))).toMatchObject({ outcome: 'rejected', errorCode: 80007 })
  })
  it.each([[500], [502], [503], [408]])('HTTP %i may have been processed: unknown', (status) => {
    expect(classifySendError(meta(status))).toMatchObject({ outcome: 'unknown' })
  })
  it('network errors and timeouts are unknown', () => {
    expect(classifySendError(new TypeError('fetch failed'))).toEqual({ outcome: 'unknown', reason: 'acceptance_unknown' })
    expect(classifySendError(new SendTimeoutError(5))).toEqual({ outcome: 'unknown', reason: 'timeout' })
  })
})

describe('withTimeout', () => {
  it('passes a result through and rejects a slow call without an unhandled rejection', async () => {
    await expect(withTimeout(Promise.resolve('ok'), 50)).resolves.toBe('ok')
    const slowFail = new Promise<never>((_, rej) => setTimeout(() => rej(new Error('late')), 30))
    await expect(withTimeout(slowFail, 5)).rejects.toBeInstanceOf(SendTimeoutError)
    await new Promise((r) => setTimeout(r, 50))
  })
})

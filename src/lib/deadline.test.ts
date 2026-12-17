import { afterEach, describe, expect, it, vi } from 'vitest'
import { DeadlineExceeded, msLeft, withDeadline } from './deadline'
import { checkAppSecretOwnsToken } from './whatsapp/meta-api'

afterEach(() => vi.unstubAllGlobals())

describe('withDeadline', () => {
  it('passes the result through while time remains, and without a deadline', async () => {
    expect(await withDeadline(async () => 1, Date.now() + 1000)).toBe(1)
    expect(await withDeadline(async () => 2, undefined)).toBe(2)
    expect(msLeft(undefined)).toBe(Number.POSITIVE_INFINITY)
  })
  it('does not even start work after the deadline', async () => {
    const start = vi.fn(async () => 1)
    await expect(withDeadline(start, Date.now() - 1)).rejects.toBeInstanceOf(DeadlineExceeded)
    expect(start).not.toHaveBeenCalled()
  })
  it('stops waiting for work that outlives the deadline', async () => {
    await expect(withDeadline(() => new Promise<never>(() => {}), Date.now() + 30)).rejects.toBeInstanceOf(DeadlineExceeded)
  })
  it('keeps the work\'s own error', async () => {
    await expect(withDeadline(async () => { throw new Error('boom') }, Date.now() + 1000)).rejects.toThrow('boom')
  })
})

describe('checkAppSecretOwnsToken with a shared deadline', () => {
  it('makes no request once the budget is spent, and answers "unknown" (not "not_owner")', async () => {
    const f = vi.fn()
    vi.stubGlobal('fetch', f)
    expect(await checkAppSecretOwnsToken({ accessToken: 't', appSecret: 's', deadline: Date.now() - 1 })).toBe('unknown')
    expect(f).not.toHaveBeenCalled()
  })
})

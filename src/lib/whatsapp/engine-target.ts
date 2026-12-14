/**
 * What the webhook already knows about the person it is replying to, so
 * the engine send does not read it again within the same request.
 *
 * Only ever filled from rows loaded with an account filter. It carries no
 * safety state: pause, shadow mode and the 24-hour window are read fresh
 * by the outbound guard.
 */

import { AsyncLocalStorage } from 'node:async_hooks'

export interface EngineTarget {
  accountId: string
  conversationId: string
  contact: { id: string; phone: string | null; wa_user_id: string | null }
  credentials: { phoneNumberId: string; accessToken: string }
}

const store = new AsyncLocalStorage<EngineTarget | null>()

export function withEngineTarget<T>(target: EngineTarget | null, fn: () => T): T {
  return target ? store.run(target, fn) : fn()
}

export function engineTargetFor(accountId: string): EngineTarget | null {
  const target = store.getStore()
  return target && target.accountId === accountId ? target : null
}

/** One shared time budget for a chain of awaited steps (lookup, verification, backoff, write). */
export class DeadlineExceeded extends Error {
  constructor() {
    super('deadline exceeded')
    this.name = 'DeadlineExceeded'
  }
}

/** Milliseconds left before `deadline` (epoch ms); Infinity when there is none. */
export const msLeft = (deadline: number | undefined): number =>
  deadline === undefined ? Number.POSITIVE_INFINITY : deadline - Date.now()

/**
 * Stop WAITING for `work` once the deadline passes (rejects with DeadlineExceeded). The underlying
 * request cannot always be cancelled, so only use it for steps that are safe to repeat; a step that
 * is already past the deadline is not started at all.
 */
export function withDeadline<T>(start: () => PromiseLike<T>, deadline: number | undefined): Promise<T> {
  const left = msLeft(deadline)
  if (left <= 0) return Promise.reject(new DeadlineExceeded())
  if (!Number.isFinite(left)) return Promise.resolve(start())
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DeadlineExceeded()), left)
    Promise.resolve(start()).then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

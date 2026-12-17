import type { ReconcileSummary } from './reconcile'

export interface CronPassDeps {
  /** Undefined when reconciliation is switched off. */
  reconcile?: () => Promise<ReconcileSummary>
  followups: () => Promise<unknown>
}

/**
 * Reconciliation runs BEFORE follow-ups so a failure clears stale quota evidence first, and the
 * follow-up pass is skipped when evidence may still be trusted (a failure that could not be cleared,
 * or a reconciliation pass that could not run). 078 would otherwise accept it for up to 36 hours.
 */
export async function runCronPasses(deps: CronPassDeps): Promise<{ reconciliation?: unknown; followups: unknown }> {
  let reconciliation: ReconcileSummary | { error: string } | undefined
  let blocking = false
  if (deps.reconcile) {
    try {
      reconciliation = await deps.reconcile()
      blocking = reconciliation.blocking
    } catch {
      reconciliation = { error: 'reconciliation failed' }
      blocking = true
    }
  }
  const followups = blocking
    ? { skipped: 'quota_reconciliation_unsafe' }
    : await deps.followups().catch((err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }))
  return { reconciliation, followups }
}

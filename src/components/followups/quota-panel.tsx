import { useTranslations } from 'next-intl'
import { CheckCircle2, HelpCircle, OctagonAlert } from 'lucide-react'

import { quotaState, type QuotaState } from '@/lib/followups/ui-model'
import { cn } from '@/lib/utils'
import { useDateTime } from './job-card'
import type { FollowupSettings, QuotaRecord } from './types'

const TONE: Record<QuotaState, string> = {
  ok: 'border-emerald-500/30 bg-emerald-500/5',
  uncertain: 'border-amber-500/40 bg-amber-500/10',
  exhausted: 'border-destructive/40 bg-destructive/5',
}
const ICON = { ok: CheckCircle2, uncertain: HelpCircle, exhausted: OctagonAlert } as const

/**
 * Free service-message quota per phone number for the current month, as the database will judge it
 * when a follow-up is claimed. "Uncertain" means follow-ups are blocked, never sent on a guess.
 */
export function QuotaPanel({ rows, settings, now }: { rows: QuotaRecord[]; settings: FollowupSettings; now: Date }) {
  const t = useTranslations('Followups.quota')
  const fmt = useDateTime()
  const list = rows.length ? rows : [null]

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">{t('intro')}</p>
      <ul className="space-y-3">
        {list.map((row, i) => {
          const { state, used, remaining } = quotaState(row, settings, now)
          const Icon = ICON[state]
          const limit = row?.free_limit ?? 1000
          const pct = Math.min(100, Math.round((used / limit) * 100))
          return (
            <li key={row?.phone_number_id ?? i} className={cn('rounded-lg border p-4', TONE[state])}>
              <div className="flex items-center gap-2">
                <Icon className="size-5 shrink-0" aria-hidden />
                <p className="font-medium">{t(`state.${state}`)}</p>
              </div>
              <p className="mt-1 text-sm text-muted-foreground">{t(`stateHelp.${state}`)}</p>

              <div className="mt-3" role="img" aria-label={t('usedOf', { used, limit })}>
                <div className="h-2 overflow-hidden rounded-full bg-muted">
                  <div className="h-full rounded-full bg-primary" style={{ width: `${pct}%` }} />
                </div>
                <p className="mt-1 text-xs text-muted-foreground">{t('usedOf', { used, limit })}</p>
              </div>

              <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4">
                <div><dt className="text-xs text-muted-foreground">{t('confirmed')}</dt><dd>{row?.confirmed_free ?? 0}</dd></div>
                <div><dt className="text-xs text-muted-foreground">{t('reserved')}</dt><dd>{row?.reserved ?? 0}</dd></div>
                <div><dt className="text-xs text-muted-foreground">{t('metaReported')}</dt><dd>{row?.meta_reported_free ?? t('none')}</dd></div>
                <div><dt className="text-xs text-muted-foreground">{t('remaining')}</dt><dd>{remaining}</dd></div>
              </dl>
              <p className="mt-2 text-xs text-muted-foreground">
                {row?.reconciled_at ? t('reconciledAt', { when: fmt(row.reconciled_at) }) : t('neverReconciled')}
              </p>
            </li>
          )
        })}
      </ul>
      {settings.quota_requires_reconciliation && <p className="text-xs text-muted-foreground">{t('reconcileNote', { hours: settings.quota_max_reconcile_age_hours })}</p>}
    </div>
  )
}

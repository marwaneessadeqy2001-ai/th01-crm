import { useLocale, useTranslations } from 'next-intl'
import { Loader2 } from 'lucide-react'

import { needsAttention, reasonKey } from '@/lib/followups/ui-model'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { StatusBadge } from './status-badge'
import type { FollowupJob } from './types'

export function useDateTime() {
  const locale = useLocale()
  return (iso: string | null | undefined) =>
    iso ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso)) : ''
}

/** Why a follow-up ended the way it did, in words; an unknown code is shown as-is, never hidden. */
export function ReasonText({ reason, status }: { reason: string | null; status: string }) {
  const t = useTranslations('Followups.reasons')
  const key = reasonKey(reason)
  if (!reason) return null
  return (
    <p className={cn('text-sm', needsAttention(status) ? 'text-foreground' : 'text-muted-foreground')}>
      {key ? t(key) : reason}
    </p>
  )
}

export function JobCard({
  job, canAct, busy, onCancel, onResolve, showOrder = true,
}: {
  job: FollowupJob
  canAct: boolean
  busy?: boolean
  onCancel?: (id: string) => void
  onResolve?: (id: string, wasSent: boolean) => void
  showOrder?: boolean
}) {
  const t = useTranslations('Followups.jobs')
  const tc = useTranslations('Followups.cost')
  const fmt = useDateTime()
  const cancellable = job.status === 'scheduled'
  const unknown = job.status === 'unknown_outcome'
  const ruleName = job.rule_snapshot?.name
  const who = job.contact?.name || job.contact?.phone || t('unknownContact')

  return (
    <li className={cn('rounded-lg border bg-card p-3 text-sm', needsAttention(job.status) ? 'border-amber-500/40' : 'border-border')}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium" dir="auto">{who}</p>
          {showOrder && job.deal?.title && <p className="truncate text-xs text-muted-foreground" dir="auto">{job.deal.title}</p>}
          {ruleName && <p className="truncate text-xs text-muted-foreground" dir="auto">{ruleName}</p>}
        </div>
        <StatusBadge status={job.status} />
      </div>

      <ReasonText reason={job.reason} status={job.status} />
      {job.error_code != null && <p className="text-xs text-muted-foreground">{t('errorCode', { code: job.error_code })}</p>}

      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
        <dt>{job.status === 'scheduled' ? t('runAt') : t('time')}</dt>
        <dd>{fmt(job.sent_at ?? job.run_at)}</dd>
        {job.delivered_at && (<><dt>{t('deliveredAt')}</dt><dd>{fmt(job.delivered_at)}</dd></>)}
        {job.read_at && (<><dt>{t('readAt')}</dt><dd>{fmt(job.read_at)}</dd></>)}
        {job.failed_at && (<><dt>{t('failedAt')}</dt><dd>{fmt(job.failed_at)}</dd></>)}
        {job.cost_class && (<><dt>{t('cost')}</dt><dd>{tc.has(job.cost_class) ? tc(job.cost_class) : job.cost_class}</dd></>)}
      </dl>

      {unknown && (
        <p className="mt-2 rounded-md bg-amber-500/10 p-2 text-xs text-amber-900 dark:text-amber-200">{t('unknownHelp')}</p>
      )}

      {canAct && (cancellable || unknown) && (
        <div className="mt-3 flex flex-wrap gap-2">
          {cancellable && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => onCancel?.(job.id)}>
              {busy && <Loader2 className="animate-spin" aria-hidden />}
              {t('cancel')}
            </Button>
          )}
          {unknown && (
            <>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => onResolve?.(job.id, true)}>{t('wasSent')}</Button>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => onResolve?.(job.id, false)}>{t('wasNotSent')}</Button>
            </>
          )}
        </div>
      )}
    </li>
  )
}

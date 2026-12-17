import { useState } from 'react'
import { useTranslations } from 'next-intl'

import { needsAttention } from '@/lib/followups/ui-model'
import { cn } from '@/lib/utils'
import { JobCard } from './job-card'
import type { FollowupJob } from './types'

const FILTERS = ['all', 'attention', 'scheduled', 'sent'] as const
type Filter = (typeof FILTERS)[number]

const match = (f: Filter, s: string) =>
  f === 'all' || (f === 'attention' && needsAttention(s)) || (f === 'scheduled' && s === 'scheduled') ||
  (f === 'sent' && ['sending', 'sent', 'delivered', 'read'].includes(s))

/** Delivery summary and the full log of follow-ups, newest first. */
export function ActivityPanel({
  jobs, canAct, busyId, onCancel, onResolve,
}: {
  jobs: FollowupJob[]
  canAct: boolean
  busyId: string | null
  onCancel: (id: string) => void
  onResolve: (id: string, wasSent: boolean) => void
}) {
  const t = useTranslations('Followups.activity')
  const ts = useTranslations('Followups.status')
  const [filter, setFilter] = useState<Filter>('all')
  const counts = jobs.reduce<Record<string, number>>((m, j) => ((m[j.status] = (m[j.status] ?? 0) + 1), m), {})
  const shown = jobs.filter((j) => match(filter, j.status))
  const attention = jobs.filter((j) => needsAttention(j.status)).length

  return (
    <div className="space-y-4">
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {(['delivered', 'read', 'blocked', 'unknown_outcome'] as const).map((s) => (
          <div key={s} className="rounded-lg border border-border bg-card p-3">
            <dt className="truncate text-xs text-muted-foreground">{ts(s)}</dt>
            <dd className="text-xl font-semibold">{counts[s] ?? 0}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-muted-foreground">{t('recent', { count: jobs.length })}</p>

      <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1" role="group" aria-label={t('filter')}>
        {FILTERS.map((f) => (
          <button
            key={f}
            type="button"
            aria-pressed={filter === f}
            onClick={() => setFilter(f)}
            className={cn('shrink-0 rounded-full border px-3 py-1 text-sm', filter === f ? 'border-primary bg-primary/10' : 'border-border text-muted-foreground hover:bg-muted')}
          >
            {t(`filters.${f}`)}{f === 'attention' && attention > 0 ? ` (${attention})` : ''}
          </button>
        ))}
      </div>

      {shown.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border p-8 text-center text-sm text-muted-foreground">{t('empty')}</p>
      ) : (
        <ul className="space-y-2">
          {shown.map((j) => (
            <JobCard key={j.id} job={j} canAct={canAct} busy={busyId === j.id} onCancel={onCancel} onResolve={onResolve} />
          ))}
        </ul>
      )}
    </div>
  )
}

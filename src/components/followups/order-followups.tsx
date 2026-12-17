'use client'

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { toast } from 'sonner'

import { createClient } from '@/lib/supabase/client'
import { rpcOutcome } from '@/lib/followups/ui-model'
import { JobCard, ReasonText, useDateTime } from './job-card'
import type { FollowupEvent, FollowupJob } from './types'

const JOB_COLUMNS =
  'id, status, reason, arm_stage, attempt, run_at, sent_at, cost_class, delivery_status, delivered_at, read_at, failed_at, error_code, rule_snapshot, contact:contacts(name, phone), deal:deals(title)'

/** Follow-up history of one order: each follow-up with its delivery result, and the event trail. */
export function OrderFollowups({ orderId, canAct }: { orderId: string; canAct: boolean }) {
  const t = useTranslations('Followups.order')
  const [jobs, setJobs] = useState<FollowupJob[] | null>(null)
  const [events, setEvents] = useState<FollowupEvent[]>([])
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)

  const load = useCallback(async () => {
    const db = createClient()
    const [j, e] = await Promise.all([
      db.from('followup_jobs').select(JOB_COLUMNS).eq('deal_id', orderId).order('created_at', { ascending: false }),
      db.from('followup_events').select('id, event_type, reason, actor_type, created_at').eq('deal_id', orderId).order('id', { ascending: false }).limit(30),
    ])
    if (j.error || e.error) { setFailed(true); return }
    setFailed(false)
    setJobs((j.data ?? []) as unknown as FollowupJob[])
    setEvents((e.data ?? []) as unknown as FollowupEvent[])
  }, [orderId])

  useEffect(() => { void Promise.resolve().then(load) }, [load])

  const act = async (fn: () => PromiseLike<{ data?: unknown; error: unknown }>, id: string, ok: string) => {
    setBusy(id)
    const res = await fn()
    setBusy(null)
    const outcome = rpcOutcome(res)
    if (outcome === 'error') { toast.error(t('failed')); return }
    // false = nothing changed (the follow-up had already moved on): never a success message, refresh instead.
    if (outcome === 'stale') toast.error(t('alreadyChanged'))
    else toast.success(ok)
    await load()
  }

  return (
    <section aria-label={t('title')}>
      <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{t('title')}</p>
      {failed ? (
        <p className="mt-2 text-xs text-destructive" role="alert">{t('loadFailed')}</p>
      ) : jobs === null ? (
        <p className="mt-2 text-xs text-muted-foreground">{t('loading')}</p>
      ) : (
        <OrderFollowupsList
          jobs={jobs} events={events} canAct={canAct} busyId={busy}
          onCancel={(id) => void act(() => createClient().rpc('followup_cancel_job', { p_job: id, p_reason: 'cancelled_by_staff' }), id, t('cancelled'))}
          onResolve={(id, sent) => void act(() => createClient().rpc('followup_resolve_unknown', { p_job: id, p_was_sent: sent }), id, t('resolved'))}
        />
      )}
    </section>
  )
}

/** Presentational list: each follow-up with its result, then the event trail. */
export function OrderFollowupsList({
  jobs, events, canAct, busyId, onCancel, onResolve,
}: {
  jobs: FollowupJob[]
  events: FollowupEvent[]
  canAct: boolean
  busyId: string | null
  onCancel: (id: string) => void
  onResolve: (id: string, wasSent: boolean) => void
}) {
  const t = useTranslations('Followups.order')
  const te = useTranslations('Followups.events')
  const fmt = useDateTime()
  return (
    <>
      {jobs.length === 0 ? (
        <p className="mt-2 text-xs text-muted-foreground">{t('none')}</p>
      ) : (
        <ul className="mt-2 space-y-2">
          {jobs.map((j) => (
            <JobCard key={j.id} job={j} canAct={canAct} busy={busyId === j.id} showOrder={false} onCancel={onCancel} onResolve={onResolve} />
          ))}
        </ul>
      )}
      {events.length > 0 && (
        <ul className="mt-3 space-y-1.5 border-s border-border ps-3">
          {events.map((e) => (
            <li key={e.id} className="text-xs">
              <div className="flex flex-wrap justify-between gap-x-3">
                <span className="font-medium">{te.has(e.event_type) ? te(e.event_type) : e.event_type.replace(/_/g, ' ')}</span>
                <span className="text-muted-foreground">{fmt(e.created_at)}</span>
              </div>
              <ReasonText reason={e.reason} status="event" />
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

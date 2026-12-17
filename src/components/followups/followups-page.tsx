'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Loader2, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'

import { createClient } from '@/lib/supabase/client'
import { useAuth } from '@/hooks/use-auth'
import { BASE_SETTINGS, draftToRow, hasExampleMarker, rowToDraft, rpcOutcome, selectCurrentQuota, settingsWrite, validateSettings, type RuleDraft, type SettingsIntent } from '@/lib/followups/ui-model'
import { Button } from '@/components/ui/button'
import { FollowupsView } from './followups-view'
import type { FollowupJob, FollowupRule, FollowupSettings, FollowupTask, Option, QuotaRecord } from './types'

export const DEFAULT_SETTINGS: FollowupSettings = BASE_SETTINGS

const SETTINGS_COLUMNS = Object.keys(DEFAULT_SETTINGS).join(', ')
const JOB_COLUMNS =
  'id, status, reason, arm_stage, attempt, run_at, sent_at, cost_class, delivery_status, delivered_at, read_at, failed_at, error_code, rule_snapshot, contact:contacts(name, phone), deal:deals(title)'

interface Data {
  settings: FollowupSettings
  rules: FollowupRule[]
  jobs: FollowupJob[]
  tasks: FollowupTask[]
  quotaRows: QuotaRecord[] // recent periods as loaded; the current month is picked at render time
  products: Option[]
  tags: Option[]
}

/** Loads one account's follow-up data. A failed read is an error screen, never an empty list. */
export function FollowupsPage() {
  const t = useTranslations('Followups')
  const { accountId, canEditSettings, canSendMessages, loading: authLoading } = useAuth()
  const [data, setData] = useState<Data | null>(null)
  const [failed, setFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [now, setNow] = useState(() => new Date())
  const lastLoad = useRef(0)

  const load = useCallback(async () => {
    if (!accountId) return
    const db = createClient()
    const period = new Date()
    period.setUTCDate(1)
    lastLoad.current = Date.now()
    const res = await Promise.all([
      db.from('followup_settings').select(SETTINGS_COLUMNS).eq('account_id', accountId).maybeSingle(),
      db.from('followup_rules').select('*').eq('account_id', accountId).order('created_at'),
      db.from('followup_jobs').select(JOB_COLUMNS).eq('account_id', accountId).order('created_at', { ascending: false }).limit(200),
      db.from('followup_tasks').select('id, reason, status, suggestion, due_at, created_at, contact:contacts(name, phone)').eq('account_id', accountId).eq('status', 'open').order('created_at', { ascending: false }).limit(100),
      db.from('messaging_quota').select('phone_number_id, period_start, free_limit, confirmed_free, reserved, meta_reported_free, reconciled_at').eq('account_id', accountId).order('period_start', { ascending: false }).limit(6),
      db.from('products').select('id, name').eq('account_id', accountId).order('name'),
      db.from('tags').select('id, name').eq('account_id', accountId).order('name'),
    ])
    if (res.some((r) => r.error)) {
      setFailed(true)
      return
    }
    const [settings, rules, jobs, tasks, quota, products, tags] = res
    const merged = { ...DEFAULT_SETTINGS, ...((settings.data as unknown as Partial<FollowupSettings> | null) ?? {}) }
    setData({
      settings: merged,
      rules: (rules.data ?? []) as unknown as FollowupRule[],
      jobs: (jobs.data ?? []) as unknown as FollowupJob[],
      tasks: (tasks.data ?? []) as unknown as FollowupTask[],
      quotaRows: (quota.data ?? []) as unknown as QuotaRecord[],
      products: (products.data ?? []) as Option[],
      tags: (tags.data ?? []) as Option[],
    })
    setFailed(false)
  }, [accountId])

  useEffect(() => {
    void Promise.resolve().then(load)
  }, [load])

  // An open page must not keep showing last month's evidence as current, and must not act on stale
  // data after a long time in the background: re-evaluate the clock regularly and reload on focus.
  useEffect(() => {
    const tick = () => setNow(new Date())
    const refresh = () => {
      if (document.visibilityState === 'hidden') return
      tick()
      if (Date.now() - lastLoad.current > 5_000) void load()
    }
    const timer = window.setInterval(tick, 30_000)
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('focus', refresh)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [load])

  const run = useCallback(async (fn: () => PromiseLike<{ data?: unknown; error: { message: string } | null }>, ok?: string, boolResult = false): Promise<boolean> => {
    const res = await fn()
    if (res.error) {
      toast.error(t('errors.saveFailed'))
      return false
    }
    if (boolResult && rpcOutcome(res) !== 'ok') {
      // The database changed nothing (already handled elsewhere): no success message, show fresh data.
      toast.error(t('errors.alreadyChanged'))
      await load()
      return false
    }
    if (ok) toast.success(ok)
    await load()
    return true
  }, [load, t])

  const handlers = useMemo(() => {
    const db = createClient()
    return {
      async onSaveSettings(s: FollowupSettings, intent: SettingsIntent) {
        // Only an explicit enable writes enabled=true; a plain save never writes it, a disable writes only it.
        if (!accountId || (intent !== 'disable' && validateSettings(s).length)) { toast.error(t('errors.saveFailed')); return }
        const w = settingsWrite(intent, s, accountId)
        setSaving(true)
        await run(() => w.op === 'update'
          ? db.from('followup_settings').update(w.payload).eq('account_id', accountId)
          : db.from('followup_settings').upsert(w.payload, { onConflict: 'account_id' }), t('saved'))
        setSaving(false)
      },
      async onSaveRule(draft: RuleDraft, id: string | null) {
        setSaving(true)
        const row = draftToRow(draft)
        const ok = await run(() => id
          ? db.from('followup_rules').update(row).eq('id', id).eq('account_id', accountId!)
          : db.from('followup_rules').insert({ ...row, account_id: accountId, is_active: false }), t('saved'))
        setSaving(false)
        return ok
      },
      async onToggleRule(r: FollowupRule, on: boolean) {
        const draft = rowToDraft(r)
        if (on && (r.is_example || hasExampleMarker(draft.text))) {
          toast.error(t('rules.exampleHelp'))
          return
        }
        setBusyId(r.id)
        await run(() => db.from('followup_rules').update({ is_active: on }).eq('id', r.id).eq('account_id', accountId!))
        setBusyId(null)
      },
      async onDeleteRule(r: FollowupRule) {
        setBusyId(r.id)
        await run(() => db.from('followup_rules').delete().eq('id', r.id).eq('account_id', accountId!), t('rules.deleted'))
        setBusyId(null)
      },
      async onCancelJob(id: string) {
        setBusyId(id)
        await run(() => db.rpc('followup_cancel_job', { p_job: id, p_reason: 'cancelled_by_staff' }) as unknown as PromiseLike<{ data?: unknown; error: { message: string } | null }>, t('jobs.cancelled'), true)
        setBusyId(null)
      },
      async onResolveJob(id: string, wasSent: boolean) {
        setBusyId(id)
        await run(() => db.rpc('followup_resolve_unknown', { p_job: id, p_was_sent: wasSent }) as unknown as PromiseLike<{ data?: unknown; error: { message: string } | null }>, t('jobs.resolved'), true)
        setBusyId(null)
      },
      async onCompleteTask(id: string, status: 'done' | 'dismissed', note: string) {
        setBusyId(id)
        await run(() => db.rpc('followup_task_complete', { p_task: id, p_status: status, p_note: note.trim() || null }) as unknown as PromiseLike<{ data?: unknown; error: { message: string } | null }>, undefined, true)
        setBusyId(null)
      },
    }
  }, [accountId, run, t])

  if (authLoading || (!data && !failed)) {
    return <div className="flex justify-center p-12" role="status" aria-label={t('loading')}><Loader2 className="size-6 animate-spin text-muted-foreground" /></div>
  }
  if (failed || !data) {
    return (
      <div className="mx-auto flex max-w-md flex-col items-center gap-3 p-12 text-center">
        <p className="font-medium">{t('errors.loadFailed')}</p>
        <p className="text-sm text-muted-foreground">{t('errors.loadFailedHelp')}</p>
        <Button variant="outline" onClick={() => { setFailed(false); void load() }}><RefreshCw aria-hidden />{t('errors.retry')}</Button>
      </div>
    )
  }

  // Current month in the account time zone only; no row means "no evidence", never last month's.
  const quota = selectCurrentQuota(data.quotaRows, now, data.settings.timezone)
  const { quotaRows: _quotaRows, ...view } = data
  void _quotaRows
  return (
    <FollowupsView
      {...view}
      quota={quota}
      canEdit={canEditSettings}
      canAct={canSendMessages}
      now={now}
      saving={saving}
      busyId={busyId}
      {...handlers}
    />
  )
}

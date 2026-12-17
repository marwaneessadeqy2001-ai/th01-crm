import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { CheckCircle2, Loader2 } from 'lucide-react'

import { reasonKey } from '@/lib/followups/ui-model'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { useDateTime } from './job-card'
import type { FollowupTask } from './types'

/** Follow-ups the system could not or should not send: a person decides. */
export function TasksPanel({
  tasks, canAct, busyId, onComplete,
}: {
  tasks: FollowupTask[]
  canAct: boolean
  busyId: string | null
  onComplete: (id: string, status: 'done' | 'dismissed', note: string) => void
}) {
  const t = useTranslations('Followups.tasks')
  const tr = useTranslations('Followups.reasons')
  const fmt = useDateTime()
  const [notes, setNotes] = useState<Record<string, string>>({})

  if (tasks.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
        <CheckCircle2 className="size-6" aria-hidden />
        <p>{t('empty')}</p>
      </div>
    )
  }
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">{t('intro')}</p>
      <ul className="space-y-3">
        {tasks.map((task) => {
          const key = reasonKey(task.reason)
          return (
            <li key={task.id} className="rounded-lg border border-border bg-card p-3 text-sm">
              <p className="font-medium" dir="auto">{task.contact?.name || task.contact?.phone || t('unknownContact')}</p>
              <p className="text-muted-foreground">{key ? tr(key) : task.reason}</p>
              {task.suggestion?.text && <p className="mt-1 whitespace-pre-wrap break-words rounded-md bg-muted/60 p-2 text-xs" dir="auto">{task.suggestion.text}</p>}
              <p className="mt-1 text-xs text-muted-foreground">{t('created', { when: fmt(task.created_at) })}</p>
              {canAct && (
                <div className="mt-3 space-y-2">
                  <Textarea rows={2} dir="auto" placeholder={t('notePlaceholder')} value={notes[task.id] ?? ''}
                    onChange={(e) => setNotes((n) => ({ ...n, [task.id]: e.target.value }))} maxLength={1000} aria-label={t('note')} />
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" disabled={busyId === task.id} onClick={() => onComplete(task.id, 'done', notes[task.id] ?? '')}>
                      {busyId === task.id && <Loader2 className="animate-spin" aria-hidden />}{t('done')}
                    </Button>
                    <Button size="sm" variant="outline" disabled={busyId === task.id} onClick={() => onComplete(task.id, 'dismissed', notes[task.id] ?? '')}>{t('dismiss')}</Button>
                  </div>
                </div>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

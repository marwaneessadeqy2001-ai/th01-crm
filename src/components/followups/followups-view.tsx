import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { AlertTriangle, Power, PowerOff } from 'lucide-react'

import { emptyDraft, rowToDraft, type RuleDraft, type SettingsIntent } from '@/lib/followups/ui-model'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ActivityPanel } from './activity-panel'
import { QuotaPanel } from './quota-panel'
import { RuleEditor } from './rule-editor'
import { RulesPanel } from './rules-panel'
import { SettingsPanel } from './settings-panel'
import { TasksPanel } from './tasks-panel'
import type { FollowupJob, FollowupRule, FollowupSettings, FollowupTask, Option, QuotaRecord } from './types'

export interface FollowupsViewProps {
  settings: FollowupSettings
  rules: FollowupRule[]
  jobs: FollowupJob[]
  tasks: FollowupTask[]
  quota: QuotaRecord[]
  products: Option[]
  tags: Option[]
  canEdit: boolean
  canAct: boolean
  now: Date
  saving: boolean
  busyId: string | null
  initialTab?: string
  onSaveSettings: (s: FollowupSettings, intent: SettingsIntent) => void
  /** Resolves true when saved; the editor stays open (draft kept) otherwise. */
  onSaveRule: (draft: RuleDraft, id: string | null) => Promise<boolean>
  onToggleRule: (r: FollowupRule, on: boolean) => void
  onDeleteRule: (r: FollowupRule) => void
  onCancelJob: (id: string) => void
  onResolveJob: (id: string, wasSent: boolean) => void
  onCompleteTask: (id: string, status: 'done' | 'dismissed', note: string) => void
}

/** The whole Smart Follow-ups screen, free of data fetching so it can be previewed and tested. */
export function FollowupsView(p: FollowupsViewProps) {
  const t = useTranslations('Followups')
  const [tab, setTab] = useState(p.initialTab ?? 'overview')
  const [editing, setEditing] = useState<{ id: string | null; draft: RuleDraft } | null>(null)
  const [deleting, setDeleting] = useState<FollowupRule | null>(null)
  const attention = p.jobs.filter((j) => j.status === 'unknown_outcome' || j.status === 'blocked' || j.status === 'failed').length

  return (
    <div className="mx-auto w-full min-w-0 max-w-5xl space-y-5 overflow-x-clip p-4 sm:p-6">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold sm:text-2xl">{t('title')}</h1>
        <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
      </header>

      <div
        className={p.settings.enabled
          ? 'flex items-center gap-3 rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-3'
          : 'flex items-center gap-3 rounded-lg border border-border bg-muted/50 p-3'}
        role="status"
      >
        {p.settings.enabled ? <Power className="size-5 shrink-0 text-emerald-600" aria-hidden /> : <PowerOff className="size-5 shrink-0 text-muted-foreground" aria-hidden />}
        <div className="min-w-0 flex-1">
          <p className="font-medium">{p.settings.enabled ? t('banner.on') : t('banner.off')}</p>
          <p className="text-sm text-muted-foreground">{p.settings.enabled ? t('banner.onHelp') : t('banner.offHelp')}</p>
        </div>
        {!p.settings.enabled && p.canEdit && <Button size="sm" variant="outline" onClick={() => setTab('settings')}>{t('banner.review')}</Button>}
      </div>

      {attention > 0 && (
        <button type="button" onClick={() => setTab('activity')} className="flex w-full items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-start text-sm">
          <AlertTriangle className="size-4 shrink-0" aria-hidden />
          <span>{t('attention', { count: attention })}</span>
        </button>
      )}

      <Tabs value={tab} onValueChange={(v) => setTab(String(v))} className="min-w-0 max-w-full">
        <div className="-mx-4 max-w-[100vw] overflow-x-auto px-4 sm:mx-0 sm:max-w-full sm:px-0">
          <TabsList className="w-max">
            <TabsTrigger value="overview">{t('tabs.overview')}</TabsTrigger>
            <TabsTrigger value="rules">{t('tabs.rules')}</TabsTrigger>
            <TabsTrigger value="tasks">{t('tabs.tasks')}{p.tasks.length > 0 ? ` (${p.tasks.length})` : ''}</TabsTrigger>
            <TabsTrigger value="activity">{t('tabs.activity')}</TabsTrigger>
            <TabsTrigger value="settings">{t('tabs.settings')}</TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="overview" className="space-y-4 pt-3">
          <h2 className="text-base font-medium">{t('quota.title')}</h2>
          <QuotaPanel rows={p.quota} settings={p.settings} now={p.now} />
        </TabsContent>

        <TabsContent value="rules" className="pt-3">
          <RulesPanel
            rules={p.rules} products={p.products} canEdit={p.canEdit} followupsEnabled={p.settings.enabled} busyId={p.busyId}
            onNew={() => setEditing({ id: null, draft: emptyDraft() })}
            onEdit={(r) => setEditing({ id: r.id, draft: rowToDraft(r) })}
            onToggle={p.onToggleRule}
            onDelete={(r) => setDeleting(r)}
          />
        </TabsContent>

        <TabsContent value="tasks" className="pt-3">
          <TasksPanel tasks={p.tasks} canAct={p.canAct} busyId={p.busyId} onComplete={p.onCompleteTask} />
        </TabsContent>

        <TabsContent value="activity" className="pt-3">
          <ActivityPanel jobs={p.jobs} canAct={p.canAct} busyId={p.busyId} onCancel={p.onCancelJob} onResolve={p.onResolveJob} />
        </TabsContent>

        <TabsContent value="settings" className="pt-3">
          <SettingsPanel key={JSON.stringify(p.settings)} value={p.settings} canEdit={p.canEdit} saving={p.saving} onSave={p.onSaveSettings} />
        </TabsContent>
      </Tabs>

      {editing && (
        <RuleEditor
          open
          key={editing.id ?? 'new'}
          initial={editing.draft}
          products={p.products}
          tags={p.tags}
          saving={p.saving}
          onClose={() => setEditing(null)}
          onSave={async (d) => { if (await p.onSaveRule(d, editing.id)) setEditing(null) }}
        />
      )}

      <Dialog open={!!deleting} onOpenChange={(o) => !o && setDeleting(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('rules.deleteTitle')}</DialogTitle>
            <DialogDescription dir="auto">{t('rules.deleteBody', { name: deleting?.name ?? '' })}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleting(null)}>{t('rules.keep')}</Button>
            <Button variant="destructive" onClick={() => { if (deleting) p.onDeleteRule(deleting); setDeleting(null) }}>{t('rules.delete')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

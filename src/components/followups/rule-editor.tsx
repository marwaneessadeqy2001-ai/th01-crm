import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Loader2 } from 'lucide-react'

import {
  DELAY_UNITS, MAX_MESSAGE_LENGTH, TRIGGER_STAGES, VARIABLES, previewText, unknownVariables, validateRule,
  type RuleDraft, type RuleIssue,
} from '@/lib/followups/ui-model'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import type { Option } from './types'

const SELECT = 'h-9 w-full rounded-md border border-border bg-background px-2 text-sm text-foreground'

function TagPicker({ label, tags, value, onChange }: { label: string; tags: Option[]; value: string[]; onChange: (v: string[]) => void }) {
  const t = useTranslations('Followups.editor')
  if (!tags.length) return null
  return (
    <div className="space-y-1.5">
      <Label>{label}</Label>
      <div className="flex flex-wrap gap-1.5">
        {tags.map((tag) => {
          const on = value.includes(tag.id)
          return (
            <button
              key={tag.id}
              type="button"
              aria-pressed={on}
              onClick={() => onChange(on ? value.filter((x) => x !== tag.id) : [...value, tag.id])}
              className={cn('rounded-full border px-2.5 py-1 text-xs transition-colors', on ? 'border-primary bg-primary/10 text-foreground' : 'border-border text-muted-foreground hover:bg-muted')}
              dir="auto"
            >
              {tag.name}
            </button>
          )
        })}
      </div>
      {value.length === 0 && <p className="text-xs text-muted-foreground">{t('noTagSelected')}</p>}
    </div>
  )
}

/**
 * Create or edit a rule. Saving never activates it (activation is a separate switch on the list) and
 * clears the example flag; placeholder "[EXAMPLE" text cannot be saved.
 */
export function RuleEditor({
  open, initial, products, tags, saving, onSave, onClose,
}: {
  open: boolean
  initial: RuleDraft
  products: Option[]
  tags: Option[]
  saving: boolean
  onSave: (d: RuleDraft) => void | Promise<void>
  onClose: () => void
}) {
  const t = useTranslations('Followups.editor')
  const ts = useTranslations('Followups.stages')
  const [d, setD] = useState(initial)
  const [touched, setTouched] = useState(false)
  const set = (patch: Partial<RuleDraft>) => setD((x) => ({ ...x, ...patch }))
  const issues = validateRule(d)
  const has = (i: RuleIssue) => touched && issues.includes(i)
  const unknown = unknownVariables(d.text)
  const insert = (token: string) => set({ text: `${d.text}${d.text && !d.text.endsWith(' ') ? ' ' : ''}${token}` })

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('subtitle')}</DialogDescription>
        </DialogHeader>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="fr-name">{t('name')}</Label>
            <Input id="fr-name" dir="auto" value={d.name} onChange={(e) => set({ name: e.target.value })} aria-invalid={has('name')} />
            {has('name') && <p className="text-xs text-destructive" role="alert">{t('errors.name')}</p>}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="fr-stage">{t('stage')}</Label>
            <select id="fr-stage" className={SELECT} value={d.trigger_stage} onChange={(e) => set({ trigger_stage: e.target.value as RuleDraft['trigger_stage'] })}>
              {TRIGGER_STAGES.map((s) => <option key={s} value={s}>{ts(s)}</option>)}
            </select>
            <p className="text-xs text-muted-foreground">{t('stageHelp')}</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="fr-product">{t('product')}</Label>
            <select id="fr-product" className={SELECT} value={d.product_id ?? ''} onChange={(e) => set({ product_id: e.target.value || null })} dir="auto">
              <option value="">{t('allProducts')}</option>
              {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="fr-delay">{t('delay')}</Label>
            <div className="flex gap-2">
              <Input id="fr-delay" type="number" inputMode="numeric" min={1} className="min-w-0" value={Number.isNaN(d.delayValue) ? '' : d.delayValue}
                onChange={(e) => set({ delayValue: e.target.value === '' ? Number.NaN : Number(e.target.value) })} aria-invalid={has('delay')} />
              <select aria-label={t('delayUnit')} className={cn(SELECT, 'w-auto')} value={d.delayUnit} onChange={(e) => set({ delayUnit: e.target.value as RuleDraft['delayUnit'] })}>
                {DELAY_UNITS.map((u) => <option key={u} value={u}>{t(`units.${u}`)}</option>)}
              </select>
            </div>
            <p className={cn('text-xs', has('delay') ? 'text-destructive' : 'text-muted-foreground')} role={has('delay') ? 'alert' : undefined}>{t('delayHelp')}</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="fr-attempts">{t('attempts')}</Label>
            <select id="fr-attempts" className={SELECT} value={d.max_attempts} onChange={(e) => set({ max_attempts: Number(e.target.value) })}>
              {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </div>

          <div className="space-y-1.5 sm:col-span-2">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="fr-text">{t('message')}</Label>
              <span className={cn('text-xs', d.text.length > MAX_MESSAGE_LENGTH ? 'text-destructive' : 'text-muted-foreground')}>{d.text.length}/{MAX_MESSAGE_LENGTH}</span>
            </div>
            <Textarea id="fr-text" dir="auto" rows={4} value={d.text} onChange={(e) => set({ text: e.target.value })} aria-invalid={has('text') || has('text_long') || has('example_text')} />
            <div className="flex flex-wrap gap-1.5" aria-label={t('variables')}>
              {VARIABLES.map((v) => (
                <button key={v.key} type="button" dir="ltr" onClick={() => insert(v.token)}
                  className="rounded-md border border-border bg-muted px-2 py-1 font-mono text-xs hover:bg-muted/70">{v.token}</button>
              ))}
            </div>
            {has('text') && <p className="text-xs text-destructive" role="alert">{t('errors.text')}</p>}
            {has('text_long') && <p className="text-xs text-destructive" role="alert">{t('errors.textLong')}</p>}
            {has('example_text') && <p className="text-xs text-destructive" role="alert">{t('errors.exampleText')}</p>}
            {unknown.length > 0 && <p className="text-xs text-amber-700 dark:text-amber-300">{t('unknownVariables', { names: unknown.join(', ') })}</p>}
            <p className="text-xs text-muted-foreground">{t('variablesHelp')}</p>
            {d.text.trim() && (
              <div className="rounded-lg bg-muted/60 p-3">
                <p className="text-xs font-medium text-muted-foreground">{t('preview')}</p>
                <p className="mt-1 whitespace-pre-wrap break-words text-sm" dir="auto">{previewText(d.text)}</p>
              </div>
            )}
          </div>

          <div className="space-y-3 sm:col-span-2">
            <p className="text-sm font-medium">{t('conditions')}</p>
            <TagPicker label={t('tagsPresent')} tags={tags} value={d.tagsPresent} onChange={(v) => set({ tagsPresent: v })} />
            <TagPicker label={t('tagsAbsent')} tags={tags} value={d.tagsAbsent} onChange={(v) => set({ tagsAbsent: v })} />
            {has('tag_overlap') && <p className="text-xs text-destructive" role="alert">{t('errors.tagOverlap')}</p>}
            {!tags.length && <p className="text-xs text-muted-foreground">{t('noTags')}</p>}
          </div>

          <div className="space-y-3 sm:col-span-2">
            <p className="text-sm font-medium">{t('afterSend')}</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="fr-addtag">{t('addTag')}</Label>
                <select id="fr-addtag" className={SELECT} dir="auto" value={d.addTag ?? ''} onChange={(e) => set({ addTag: e.target.value || null })}>
                  <option value="">{t('none')}</option>
                  {tags.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                </select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="fr-rmtag">{t('removeTag')}</Label>
                <select id="fr-rmtag" className={SELECT} dir="auto" value={d.removeTag ?? ''} onChange={(e) => set({ removeTag: e.target.value || null })}>
                  <option value="">{t('none')}</option>
                  {tags.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                </select>
              </div>
            </div>
            {[
              ['createTask', t('createTask')],
              ['manual_task_when_blocked', t('taskWhenBlocked')],
              ['rearm_after_reply', t('rearm')],
            ].map(([key, label]) => (
              <div key={key} className="flex items-center justify-between gap-3">
                <Label htmlFor={`fr-${key}`} className="min-w-0 flex-1 font-normal">{label}</Label>
                <Switch id={`fr-${key}`} checked={d[key as 'createTask' | 'manual_task_when_blocked' | 'rearm_after_reply']} onCheckedChange={(on) => set({ [key]: on } as Partial<RuleDraft>)} />
              </div>
            ))}
          </div>
        </div>

        <p className="text-xs text-muted-foreground">{t('savedInactive')}</p>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t('cancel')}</Button>
          <Button disabled={saving} onClick={() => { setTouched(true); if (issues.length === 0) onSave(d) }}>
            {saving && <Loader2 className="animate-spin" aria-hidden />}
            {t('save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

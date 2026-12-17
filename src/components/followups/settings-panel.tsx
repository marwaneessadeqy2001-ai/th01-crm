import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { AlertTriangle, Loader2 } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { parseKeywords, planSettingsSave, validateSettings, type SettingsIntent, type SettingsIssue } from '@/lib/followups/ui-model'
import type { FollowupSettings } from './types'

const hhmm = (v: string | null) => (v ? v.slice(0, 5) : '')
const int = (v: string) => (v.trim() === '' ? Number.NaN : Number(v))

/**
 * Global switches. Follow-ups are OFF by default and only a person turns them on, after reading what
 * it means. Reconciliation requirements are shown, not editable: they only ever fail closed here.
 */
export function SettingsPanel({
  value, canEdit, saving, onSave,
}: {
  value: FollowupSettings
  canEdit: boolean
  saving: boolean
  onSave: (next: FollowupSettings, intent: SettingsIntent) => void
}) {
  const t = useTranslations('Followups.settings')
  const [draft, setDraft] = useState(value)
  const [kwText, setKwText] = useState(() => value.optout_keywords.join(', '))
  const [confirming, setConfirming] = useState(false)
  const [blocked, setBlocked] = useState<SettingsIssue[]>([])
  const set = (patch: Partial<FollowupSettings>) => setDraft((d) => ({ ...d, ...patch }))
  const invalid = validateSettings(draft)
  // The switch is the only thing that changes `enabled`, so it is not part of "unsaved edits".
  const dirty = JSON.stringify({ ...draft, enabled: false }) !== JSON.stringify({ ...value, enabled: false })
  const quiet = draft.quiet_start !== null

  const toggleEnabled = (on: boolean) => {
    if (!on) {
      // Turning off never needs a confirmation and saves only the stored settings with enabled=false.
      const plan = planSettingsSave(value, draft, 'disable')
      if (plan.ok) onSave(plan.next, 'disable')
      return
    }
    const plan = planSettingsSave(value, draft, 'enable')
    if (!plan.ok) { setBlocked(plan.issues); return } // never activate on invalid settings
    setBlocked([])
    setConfirming(true)
  }
  const err = (k: string) => invalid.includes(k as SettingsIssue) && <p className="text-xs text-destructive" role="alert">{t(`errors.${k}`)}</p>

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-4 rounded-lg border border-border bg-card p-4">
        <div className="min-w-0">
          <p className="font-medium">{t('enableTitle')}</p>
          <p className="text-sm text-muted-foreground">{value.enabled ? t('enabledNow') : t('disabledNow')}</p>
        </div>
        <Switch
          checked={value.enabled}
          disabled={!canEdit || saving}
          onCheckedChange={toggleEnabled}
          aria-label={t('enableTitle')}
        />
      </div>

      {blocked.length > 0 && <p className="text-sm text-destructive" role="alert">{t('fixBeforeEnable')}</p>}

      <fieldset disabled={!canEdit} className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="fu-window">{t('window')}</Label>
          <Input id="fu-window" type="number" inputMode="numeric" min={60} max={1380} value={Number.isNaN(draft.window_cutoff_minutes) ? '' : draft.window_cutoff_minutes}
            onChange={(e) => set({ window_cutoff_minutes: int(e.target.value) })} />
          <p className="text-xs text-muted-foreground">{t('windowHelp')}</p>
          {err('window')}
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="fu-max">{t('maxPerOrder')}</Label>
          <Input id="fu-max" type="number" inputMode="numeric" min={0} max={10} value={Number.isNaN(draft.max_followups_per_order) ? '' : draft.max_followups_per_order}
            onChange={(e) => set({ max_followups_per_order: int(e.target.value) })} />
          <p className="text-xs text-muted-foreground">{t('maxPerOrderHelp')}</p>
          {err('max')}
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="fu-gap">{t('minGap')}</Label>
          <Input id="fu-gap" type="number" inputMode="numeric" min={0} max={1380} value={Number.isNaN(draft.min_gap_minutes) ? '' : draft.min_gap_minutes}
            onChange={(e) => set({ min_gap_minutes: int(e.target.value) })} />
          <p className="text-xs text-muted-foreground">{t('minGapHelp')}</p>
          {err('gap')}
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="fu-margin">{t('margin')}</Label>
          <Input id="fu-margin" type="number" inputMode="numeric" min={0} value={Number.isNaN(draft.quota_safety_margin) ? '' : draft.quota_safety_margin}
            onChange={(e) => set({ quota_safety_margin: int(e.target.value) })} />
          <p className="text-xs text-muted-foreground">{t('marginHelp')}</p>
          {err('margin')}
        </div>

        <div className="space-y-2 sm:col-span-2">
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="fu-quiet">{t('quietHours')}</Label>
            <Switch id="fu-quiet" checked={quiet} onCheckedChange={(on) => set(on ? { quiet_start: '21:00', quiet_end: '08:00' } : { quiet_start: null, quiet_end: null })} />
          </div>
          {quiet && (
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="fu-qs">{t('quietFrom')}</Label>
                <Input id="fu-qs" type="time" value={hhmm(draft.quiet_start)} onChange={(e) => set({ quiet_start: e.target.value || null })} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="fu-qe">{t('quietTo')}</Label>
                <Input id="fu-qe" type="time" value={hhmm(draft.quiet_end)} onChange={(e) => set({ quiet_end: e.target.value || null })} />
              </div>
            </div>
          )}
          {err('quiet')}
        </div>

        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor="fu-tz">{t('timezone')}</Label>
          <Input id="fu-tz" dir="ltr" value={draft.timezone} onChange={(e) => set({ timezone: e.target.value })} placeholder="Africa/Casablanca" />
          <p className="text-xs text-muted-foreground">{t('timezoneHelp')}</p>
          {err('timezone')}
        </div>

        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor="fu-kw">{t('optOutWords')}</Label>
          <Input id="fu-kw" dir="auto" value={kwText}
            onChange={(e) => { setKwText(e.target.value); set({ optout_keywords: parseKeywords(e.target.value) }) }} />
          <p className="text-xs text-muted-foreground">{t('optOutWordsHelp')}</p>
          {err('keywords')}
        </div>
      </fieldset>

      <div className="flex gap-2 rounded-lg border border-border bg-muted/40 p-3 text-sm text-muted-foreground">
        <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
        <p>{t('safetyNote', { hours: value.quota_max_reconcile_age_hours })}</p>
      </div>

      {canEdit && (
        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={!dirty || invalid.length > 0 || saving} onClick={() => { const plan = planSettingsSave(value, draft, 'save'); if (plan.ok) onSave(plan.next, 'save') }}>
            {saving && <Loader2 className="animate-spin" aria-hidden />}
            {t('save')}
          </Button>
          {dirty && <Button variant="ghost" onClick={() => { setDraft(value); setKwText(value.optout_keywords.join(', ')); setBlocked([]) }}>{t('discard')}</Button>}
        </div>
      )}
      {!canEdit && <p className="text-sm text-muted-foreground">{t('adminOnly')}</p>}

      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('confirmTitle')}</DialogTitle>
            <DialogDescription>{t('confirmBody')}</DialogDescription>
          </DialogHeader>
          <ul className="list-disc space-y-1 ps-5 text-sm text-muted-foreground">
            <li>{t('confirm1')}</li>
            <li>{t('confirm2')}</li>
            <li>{t('confirm3')}</li>
          </ul>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirming(false)}>{t('confirmCancel')}</Button>
            <Button onClick={() => {
              setConfirming(false)
              const plan = planSettingsSave(value, draft, 'enable')
              if (plan.ok) onSave(plan.next, 'enable')
              else setBlocked(plan.issues)
            }}>{t('confirmEnable')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

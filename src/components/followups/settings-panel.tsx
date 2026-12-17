import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { AlertTriangle, Loader2 } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { FollowupSettings } from './types'

function validTimeZone(tz: string) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz })
    return /^[A-Za-z0-9_+/-]{1,64}$/.test(tz)
  } catch {
    return false
  }
}

const hhmm = (v: string | null) => (v ? v.slice(0, 5) : '')
const int = (v: string) => (v.trim() === '' ? Number.NaN : Number(v))

export function validateSettings(s: FollowupSettings): string[] {
  const bad: string[] = []
  if (!(s.window_cutoff_minutes >= 60 && s.window_cutoff_minutes <= 1380)) bad.push('window')
  if (!(Number.isInteger(s.max_followups_per_order) && s.max_followups_per_order >= 0 && s.max_followups_per_order <= 10)) bad.push('max')
  if (!(s.min_gap_minutes >= 0 && s.min_gap_minutes <= 1380)) bad.push('gap')
  if (!(Number.isInteger(s.quota_safety_margin) && s.quota_safety_margin >= 0)) bad.push('margin')
  if ((s.quiet_start === null) !== (s.quiet_end === null)) bad.push('quiet')
  if (!validTimeZone(s.timezone)) bad.push('timezone')
  return bad
}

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
  onSave: (next: FollowupSettings) => void
}) {
  const t = useTranslations('Followups.settings')
  const [draft, setDraft] = useState(value)
  const [confirming, setConfirming] = useState(false)
  const set = (patch: Partial<FollowupSettings>) => setDraft((d) => ({ ...d, ...patch }))
  const invalid = validateSettings(draft)
  const dirty = JSON.stringify(draft) !== JSON.stringify(value)
  const quiet = draft.quiet_start !== null

  const toggleEnabled = (on: boolean) => {
    if (on) setConfirming(true)
    else onSave({ ...draft, enabled: false }) // turning off never needs a confirmation
  }
  const err = (k: string) => invalid.includes(k) && <p className="text-xs text-destructive" role="alert">{t(`errors.${k}`)}</p>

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
          <Input id="fu-kw" dir="auto" value={draft.optout_keywords.join(', ')}
            onChange={(e) => set({ optout_keywords: e.target.value.split(',').map((w) => w.trim()).filter(Boolean) })} />
          <p className="text-xs text-muted-foreground">{t('optOutWordsHelp')}</p>
        </div>
      </fieldset>

      <div className="flex gap-2 rounded-lg border border-border bg-muted/40 p-3 text-sm text-muted-foreground">
        <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
        <p>{t('safetyNote', { hours: value.quota_max_reconcile_age_hours })}</p>
      </div>

      {canEdit && (
        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={!dirty || invalid.length > 0 || saving} onClick={() => onSave(draft)}>
            {saving && <Loader2 className="animate-spin" aria-hidden />}
            {t('save')}
          </Button>
          {dirty && <Button variant="ghost" onClick={() => setDraft(value)}>{t('discard')}</Button>}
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
            <Button onClick={() => { setConfirming(false); onSave({ ...draft, enabled: true }) }}>{t('confirmEnable')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

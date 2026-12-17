import { useTranslations } from 'next-intl'
import { Pencil, Plus, Trash2 } from 'lucide-react'

import { hasExampleMarker, splitDelay, rowToDraft } from '@/lib/followups/ui-model'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import type { FollowupRule, Option } from './types'

export function RulesPanel({
  rules, products, canEdit, followupsEnabled, busyId, onNew, onEdit, onToggle, onDelete,
}: {
  rules: FollowupRule[]
  products: Option[]
  canEdit: boolean
  followupsEnabled: boolean
  busyId: string | null
  onNew: () => void
  onEdit: (r: FollowupRule) => void
  onToggle: (r: FollowupRule, on: boolean) => void
  onDelete: (r: FollowupRule) => void
}) {
  const t = useTranslations('Followups.rules')
  const ts = useTranslations('Followups.stages')
  const tu = useTranslations('Followups.editor.units')
  const productName = (id: string | null) => (id ? products.find((p) => p.id === id)?.name ?? t('unknownProduct') : t('allProducts'))

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="min-w-0 flex-1 text-sm text-muted-foreground">{t('intro')}</p>
        {canEdit && <Button onClick={onNew}><Plus aria-hidden />{t('new')}</Button>}
      </div>
      {!followupsEnabled && rules.some((r) => r.is_active) && (
        <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm">{t('globalOff')}</p>
      )}

      {rules.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border p-8 text-center text-sm text-muted-foreground">{t('empty')}</p>
      ) : (
        <ul className="space-y-3">
          {rules.map((r) => {
            const draft = rowToDraft(r)
            const { value, unit } = splitDelay(r.delay_seconds)
            const example = r.is_example || hasExampleMarker(draft.text)
            return (
              <li key={r.id} className="rounded-lg border border-border bg-card p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="break-words font-medium" dir="auto">{r.name}</p>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      <Badge variant="outline">{ts(r.trigger_stage)}</Badge>
                      <Badge variant="outline" dir="auto">{productName(r.product_id)}</Badge>
                      <Badge variant="secondary">{t('after', { value, unit: tu(unit) })}</Badge>
                      {example && <Badge variant="destructive">{t('example')}</Badge>}
                    </div>
                  </div>
                  <label className="flex items-center gap-2 text-sm">
                    <Switch
                      checked={r.is_active}
                      disabled={!canEdit || busyId === r.id || (!r.is_active && example)}
                      onCheckedChange={(on) => onToggle(r, on)}
                      aria-label={t('active')}
                    />
                    <span>{r.is_active ? t('active') : t('inactive')}</span>
                  </label>
                </div>
                <p className="mt-2 line-clamp-3 whitespace-pre-wrap break-words text-sm text-muted-foreground" dir="auto">{draft.text}</p>
                {example && <p className="mt-2 text-xs text-amber-800 dark:text-amber-300">{t('exampleHelp')}</p>}
                {canEdit && (
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" onClick={() => onEdit(r)}><Pencil aria-hidden />{t('edit')}</Button>
                    <Button size="sm" variant="ghost" disabled={busyId === r.id} onClick={() => onDelete(r)}><Trash2 aria-hidden />{t('delete')}</Button>
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

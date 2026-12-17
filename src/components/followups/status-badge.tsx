import { useTranslations } from 'next-intl'
import { AlertTriangle, CheckCheck, CircleSlash, Clock, HelpCircle, Send, XCircle } from 'lucide-react'

import { statusTone, type Tone } from '@/lib/followups/ui-model'
import { cn } from '@/lib/utils'

const TONE: Record<Tone, string> = {
  neutral: 'bg-muted text-muted-foreground',
  info: 'bg-blue-500/10 text-blue-700 dark:text-blue-300',
  success: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  warning: 'bg-amber-500/15 text-amber-800 dark:text-amber-300',
  danger: 'bg-destructive/10 text-destructive',
}

const ICON: Record<string, typeof Clock> = {
  scheduled: Clock, sending: Send, sent: Send, delivered: CheckCheck, read: CheckCheck, failed: XCircle,
  cancelled: CircleSlash, skipped: CircleSlash, blocked: AlertTriangle, unknown_outcome: HelpCircle,
}

/** Status of a follow-up, always text + icon (never colour alone). */
export function StatusBadge({ status, className }: { status: string; className?: string }) {
  const t = useTranslations('Followups.status')
  const Icon = ICON[status] ?? Clock
  return (
    <span className={cn('inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium', TONE[statusTone(status)], className)}>
      <Icon className="size-3 shrink-0" aria-hidden />
      <span className="truncate">{t.has(status) ? t(status) : status}</span>
    </span>
  )
}

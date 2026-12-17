'use client'

import { useState } from 'react'

import { FollowupsView } from '@/components/followups/followups-view'
import { OrderFollowupsList } from '@/components/followups/order-followups'
import type { FollowupJob, FollowupRule, FollowupSettings, FollowupTask, QuotaRecord } from '@/components/followups/types'

// Mock data only: no network, no database, no messages. Reachable in development builds only.
const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString()
const contact = (name: string | null) => ({ name, phone: null })

const base: FollowupJob = {
  id: '', status: 'scheduled', reason: null, arm_stage: 'preview_sent', attempt: 1, run_at: at(90), sent_at: null, cost_class: 'free',
  delivery_status: null, delivered_at: null, read_at: null, failed_at: null, error_code: null, rule_snapshot: { name: 'Preview reminder' },
  contact: contact('Customer A'), deal: { title: 'Order — Product 1' },
}

const JOBS: FollowupJob[] = [
  { ...base, id: 'j1' },
  { ...base, id: 'j2', status: 'delivered', run_at: at(-300), sent_at: at(-299), delivered_at: at(-298), delivery_status: 'delivered', contact: contact('Customer B') },
  { ...base, id: 'j3', status: 'read', run_at: at(-600), sent_at: at(-599), delivered_at: at(-598), read_at: at(-590), contact: contact('Customer C') },
  { ...base, id: 'j4', status: 'unknown_outcome', reason: 'acceptance_unknown', run_at: at(-120), cost_class: 'uncertain', contact: contact('Customer D') },
  { ...base, id: 'j5', status: 'blocked', reason: 'quota_uncertain', run_at: at(-60), cost_class: 'impossible', contact: contact(null) },
  { ...base, id: 'j6', status: 'failed', reason: 'rejected_by_meta', error_code: 131049, run_at: at(-900), contact: contact('Customer E') },
  { ...base, id: 'j7', status: 'skipped', reason: 'customer_replied', run_at: at(-1200), contact: contact('Customer F') },
]

const SETTINGS: FollowupSettings = {
  enabled: false, window_cutoff_minutes: 1380, max_followups_per_order: 2, min_gap_minutes: 60, quiet_start: '22:00', quiet_end: '08:00',
  timezone: 'Africa/Casablanca', quota_safety_margin: 50, quota_requires_reconciliation: true, quota_max_reconcile_age_hours: 36, optout_keywords: ['stop', 'unsubscribe'],
}

const actions = [{ type: 'send_message', text: 'Hi {{contact.first_name}}, still interested in {{product.name}}?' }]
const RULES: FollowupRule[] = [
  { id: 'r1', product_id: null, name: '[EXAMPLE — edit before activating] Preview reminder', trigger_stage: 'preview_sent', delay_seconds: 7200, max_attempts: 1, rearm_after_reply: false, conditions: {}, actions: [{ type: 'send_message', text: '[EXAMPLE] Edit me' }], manual_task_when_blocked: true, is_active: false, is_example: true },
  { id: 'r2', product_id: 'p1', name: 'Price question', trigger_stage: 'purchase_intent', delay_seconds: 3600, max_attempts: 2, rearm_after_reply: true, conditions: {}, actions, manual_task_when_blocked: true, is_active: true, is_example: false },
]

const TASKS: FollowupTask[] = [
  { id: 't1', reason: 'quota_uncertain', status: 'open', suggestion: { text: 'Hi, still interested?' }, due_at: at(60), created_at: at(-30), contact: contact('Customer D') },
]

const QUOTA: QuotaRecord[] = [
  { phone_number_id: 'preview-1', period_start: new Date().toISOString().slice(0, 8) + '01', free_limit: 1000, confirmed_free: 412, reserved: 3, meta_reported_free: null, reconciled_at: null },
]

export function FollowupsPreview({ tab, rtl, empty }: { tab: string; rtl: boolean; empty: boolean }) {
  const [settings, setSettings] = useState(SETTINGS)
  return (
    <div dir={rtl ? 'rtl' : 'ltr'} className="min-h-screen bg-background text-foreground">
      <FollowupsView
        settings={settings}
        rules={empty ? [] : RULES}
        jobs={empty ? [] : JOBS}
        tasks={empty ? [] : TASKS}
        quota={empty ? [] : QUOTA}
        products={[{ id: 'p1', name: 'Product 1' }]}
        tags={[{ id: 'g1', name: 'VIP' }, { id: 'g2', name: 'Paid' }]}
        canEdit canAct now={new Date()} saving={false} busyId={null} initialTab={tab}
        onSaveSettings={setSettings}
        onSaveRule={async () => true}
        onToggleRule={() => {}} onDeleteRule={() => {}} onCancelJob={() => {}} onResolveJob={() => {}} onCompleteTask={() => {}}
      />
      {tab === 'order' && <div className="mx-auto max-w-md p-4"><OrderFollowupsList jobs={JOBS.slice(0, 4)} events={[]} canAct busyId={null} onCancel={() => {}} onResolve={() => {}} /></div>}
    </div>
  )
}

import type { TriggerStage } from '@/lib/followups/ui-model'

export interface FollowupSettings {
  account_id?: string
  enabled: boolean
  window_cutoff_minutes: number
  max_followups_per_order: number
  min_gap_minutes: number
  quiet_start: string | null
  quiet_end: string | null
  timezone: string
  quota_safety_margin: number
  quota_requires_reconciliation: boolean
  quota_max_reconcile_age_hours: number
  optout_keywords: string[]
}

export interface FollowupRule {
  id: string
  product_id: string | null
  name: string
  trigger_stage: TriggerStage
  delay_seconds: number
  max_attempts: number
  rearm_after_reply: boolean
  conditions: unknown
  actions: unknown
  manual_task_when_blocked: boolean
  is_active: boolean
  is_example: boolean
}

export interface FollowupJob {
  id: string
  status: string
  reason: string | null
  arm_stage: string
  attempt: number
  run_at: string
  sent_at: string | null
  cost_class: string | null
  delivery_status: string | null
  delivered_at: string | null
  read_at: string | null
  failed_at: string | null
  error_code: number | null
  rule_snapshot: { name?: string } | null
  contact: { name: string | null; phone: string | null } | null
  deal: { title: string | null } | null
}

export interface FollowupTask {
  id: string
  reason: string
  status: string
  suggestion: { text?: string } | null
  due_at: string | null
  created_at: string
  contact: { name: string | null; phone: string | null } | null
}

export interface FollowupEvent {
  id: number
  event_type: string
  reason: string | null
  actor_type: string
  created_at: string
}

export interface QuotaRecord {
  phone_number_id: string
  period_start: string
  free_limit: number
  confirmed_free: number
  reserved: number
  meta_reported_free: number | null
  reconciled_at: string | null
}

export interface Option {
  id: string
  name: string
}

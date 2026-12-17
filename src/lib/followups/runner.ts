import type { SupabaseClient } from '@supabase/supabase-js'
import { isKillSwitchOn, withOutboundContext } from '@/lib/whatsapp/outbound-guard'
import {
  classifySendError,
  firstName,
  parseActions,
  renderText,
  withTimeout,
  type ClaimedJob,
  type FollowupAction,
  type SendOutcome,
} from './core'

/**
 * Smart follow-up runner (Phase 5.3, T-004). One pass of the automations cron:
 *
 *   followup_settle -> followup_claim_due -> per job:
 *     prepare (no side effects) -> followup_begin_send -> guarded send -> followup_record_result
 *
 * The database owns every rule (23 h window, cap of 2, quota, takeover, opt-out,
 * payment stage). The runner only does what claim_due returns, and never
 * resends: once begin_send has succeeded, anything but a definite answer is
 * recorded as an unknown outcome for a person to verify.
 */

export interface PreparedSend {
  /** Calls Meta through the outbound guard. Throws on any failure. */
  execute(): Promise<string>
  /** Stores the outgoing message row once Meta accepted it. */
  persist(wamid: string): Promise<void>
}

export interface RunnerDeps {
  db: SupabaseClient
  /** Resolve everything the send needs. Must not send or write anything. */
  prepareSend(job: ClaimedJob, text: string): Promise<PreparedSend>
  loadRenderValues(job: ClaimedJob): Promise<Record<string, string | null>>
  killSwitchOn?: () => boolean
  sendTimeoutMs?: number
  /** Stop claiming new batches after this many ms. */
  budgetMs?: number
  batchSize?: number
  log?: (msg: string, extra?: Record<string, unknown>) => void
}

export interface RunSummary {
  skipped?: 'kill_switch'
  settled?: unknown
  claimed: number
  sent: number
  blocked: number
  rejected: number
  unknown: number
  /** Claimed but closed by begin_send itself (takeover, reply or window closed in between). */
  notStarted: number
  /** Could not prepare; left claimed, settle() requeues it. */
  deferred: number
  /** Claimed with no message action; closed without sending. */
  noMessage: number
  actionErrors: number
  unsupportedActions: number
  errors: string[]
}

const DEFAULT_TIMEOUT_MS = 25_000

export async function runFollowups(deps: RunnerDeps): Promise<RunSummary> {
  const s: RunSummary = {
    claimed: 0, sent: 0, blocked: 0, rejected: 0, unknown: 0, notStarted: 0,
    deferred: 0, noMessage: 0, actionErrors: 0, unsupportedActions: 0, errors: [],
  }
  const log = deps.log ?? ((m, e) => console.warn('[followups]', m, e ?? ''))
  const rpc = async <T>(fn: string, args: Record<string, unknown>): Promise<T> => {
    const { data, error } = await deps.db.rpc(fn, args)
    if (error) throw new Error(`${fn}: ${error.message}`)
    return data as T
  }

  // Housekeeping first and always: requeue stale claims, resolve silent attempts.
  try {
    s.settled = await rpc('followup_settle', {})
  } catch (err) {
    s.errors.push(errMsg(err))
  }

  // Kill switch: do not claim at all. Jobs stay scheduled and the 23 h window,
  // not a mass of "blocked" rows, decides their fate.
  if ((deps.killSwitchOn ?? isKillSwitchOn)()) {
    s.skipped = 'kill_switch'
    return s
  }

  const started = Date.now()
  const budget = deps.budgetMs ?? 45_000
  const batch = deps.batchSize ?? 5
  for (let round = 0; round < 8 && Date.now() - started < budget; round++) {
    let jobs: ClaimedJob[]
    try {
      jobs = (await rpc<ClaimedJob[] | null>('followup_claim_due', { p_limit: batch })) ?? []
    } catch (err) {
      s.errors.push(errMsg(err))
      break
    }
    if (!jobs.length) break
    s.claimed += jobs.length
    for (const job of jobs) {
      try {
        await processJob(job)
      } catch (err) {
        // Unexpected: the job stays claimed or sending; settle() resolves it.
        s.errors.push(`${job.job_id}: ${errMsg(err)}`)
        log('job failed unexpectedly', { job: job.job_id })
      }
    }
    if (jobs.length < batch) break
  }
  return s

  async function processJob(job: ClaimedJob) {
    const actions = parseActions(job.actions)
    const send = actions.find((a): a is Extract<FollowupAction, { type: 'send_message' }> => a.type === 'send_message')
    if (!send) {
      // Nothing to say. Close it and release the quota claim_due reserved.
      await rpc('followup_record_result', { p_job: job.job_id, p_outcome: 'unknown', p_reason: 'no_message_action' })
      s.noMessage++
      return
    }

    // ---- prepare: nothing here may send or change follow-up state ----
    let prepared: PreparedSend | null = null
    let text: string | null
    try {
      text = renderText(send.text, await deps.loadRenderValues(job))
      if (text) prepared = await deps.prepareSend(job, text)
    } catch (err) {
      s.deferred++
      s.errors.push(`${job.job_id} prepare: ${errMsg(err)}`)
      return
    }
    if (!text || !prepared) {
      await record(job, { outcome: 'blocked', reason: 'render_failed' })
      return
    }

    // ---- the point of no return ----
    const begun = await rpc<boolean>('followup_begin_send', { p_job: job.job_id })
    if (!begun) {
      s.notStarted++
      return
    }

    let result: SendOutcome
    try {
      const wamid = await withTimeout(
        withOutboundContext({ origin: 'automation', conversationId: job.conversation_id }, () => prepared.execute()),
        deps.sendTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      )
      result = wamid ? { outcome: 'accepted', wamid } : { outcome: 'unknown', reason: 'no_message_id' }
    } catch (err) {
      result = classifySendError(err)
    }

    if (result.outcome === 'accepted') {
      // Meta has it. A storage failure must not turn this into a resend.
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          await prepared.persist(result.wamid)
          break
        } catch (err) {
          if (attempt === 2) s.errors.push(`${job.job_id} persist: ${errMsg(err)}`)
        }
      }
    }
    await record(job, result)
    if (result.outcome === 'accepted') await applyOtherActions(job, actions)
  }

  async function record(job: ClaimedJob, r: SendOutcome) {
    await rpc<string>('followup_record_result', {
      p_job: job.job_id,
      p_outcome: r.outcome,
      p_wamid: r.outcome === 'accepted' ? r.wamid : null,
      p_reason: r.outcome === 'accepted' ? null : r.reason,
      p_error_code: r.outcome === 'rejected' ? r.errorCode : null,
    })
    if (r.outcome === 'accepted') s.sent++
    else if (r.outcome === 'blocked') s.blocked++
    else if (r.outcome === 'rejected') s.rejected++
    else s.unknown++
  }

  // Only after a confirmed send. A failure here never affects the send record.
  async function applyOtherActions(job: ClaimedJob, actions: FollowupAction[]) {
    for (const a of actions) {
      try {
        if (a.type === 'add_tag' || a.type === 'remove_tag') {
          const { data: tag } = await deps.db.from('tags').select('id')
            .eq('id', a.tag_id).eq('account_id', job.account_id).maybeSingle()
          if (!tag) throw new Error('tag outside the account')
          const q = a.type === 'add_tag'
            ? deps.db.from('contact_tags').upsert({ contact_id: job.contact_id, tag_id: a.tag_id },
                { onConflict: 'contact_id,tag_id', ignoreDuplicates: true })
            : deps.db.from('contact_tags').delete().eq('contact_id', job.contact_id).eq('tag_id', a.tag_id)
          const { error } = await q
          if (error) throw new Error(error.message)
        } else if (a.type === 'create_task') {
          await rpc('followup_action_task', {
            p_role: 'system', p_contact: job.contact_id,
            p_reason: a.reason?.trim() || 'follow_up_sent', p_deal: job.deal_id,
          })
        } else if (a.type === 'set_order_stage') {
          // Not implemented by the runner: stage changes stay with orders and staff.
          s.unsupportedActions++
          log('set_order_stage is not executed by the runner', { job: job.job_id })
        }
      } catch (err) {
        s.actionErrors++
        s.errors.push(`${job.job_id} ${a.type}: ${errMsg(err)}`)
      }
    }
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export { firstName }

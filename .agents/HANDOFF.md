# Handoff

Last updated: 2026-12-17 by Claude Code (T-005 deferred by owner; T-006 implemented, in review).

## Git state at handoff
- Branch `th01/setup-fixes`. Application baseline `b8aea83`. Reviewed coordination commits: `0be992f` (setup) and `81641c9ead4fe8559a48810ffc15f6e8d6b0b90e` (QA-000 correction, independently reviewed in QA-001). A later commit records QA-001; run `git log --oneline -4` for its hash (a file cannot contain its own commit hash).
- Working tree should be clean; if not, someone changed files after this handoff — inspect before editing.

## What exists
Coordination infrastructure plus the T-003 webhook change (no database, deployment or VPS change): `AGENTS.md`, `CLAUDE.md`, `.agents/*`, `.gitignore` entries for `.agents/local/`, `.dev.vars`, `.dev.vars.*`. No application, database, deployment or VPS change was made.

## Current active editor
None.

## Resume instructions
1. Read `AGENTS.md`, `.agents/PROTOCOL.md`, root `PROJECT_STATUS.md` and `NEXT_TASK.md`.
2. Verify Git state against the above.
3. Pick the first `pending` task in `TASK_QUEUE.json` whose dependencies are `done` and whose owner-approval flag is satisfied.

## Exact next action (resume here)
State: T-003 is **done** (QA-006). T-004 (follow-up runner) is in `review`: code in `src/lib/followups/`, cron wiring in `src/app/api/automations/cron/route.ts`, E2E in `scripts/followups-dev/e2e-followup-runner.test.ts`. Nothing deployed; no migration added; production, VPS and Garean untouched.
1. Independent re-review (record as QA-010). QA-007, QA-008 and QA-009 are recorded as `changes_required` on 00cd5b0, dfa31aa and cca22ee; all three fixes are committed. Focus: `replayPendingMessageStatuses` in `message-status-sync.ts` (every swallowed error now reaches `failures`, and any write failure keeps the parked rows; `applyPendingMessageStatuses` unchanged for callers), the strict `replay` in `deps.ts`, the runner order record -> persist -> replay, and the E2E tests that inject returned Supabase errors. Earlier focus list still applies: `classifySendError`, nothing before `followup_begin_send`, kill switch claims nothing, `set_order_stage` not executed, hung request not cancelled.
2. Only with a passing verdict: T-004 `done`. Production later needs separate owner approval: apply 078 + 079 together, then deploy with the kill switch ON; turning follow-ups on per account stays a separate step.
3. Next in `NEXT_TASK.md`: daily `pricing_analytics` reconciliation (until then shared-number follow-ups block as quota_uncertain), then the order-stage automation step, UI, handset test. None started.

Checks: typecheck pass; lint clean on changed files (repo: known `custom-worker.ts` error); suite 2212 pass, failures: T-014 and the `ai/usage` truncation test (load-dependent, passes alone); E2E 37/37; dev verified clean (no fixtures, dev at 079). No migration, nothing deployed.

## T-003 summary (details: root `PROJECT_STATUS.md` → "T-003 result")
Pricing (type, category, subtype, pricing_model) from Meta status webhooks is parsed, stored with the status update and parked with early statuses. Files: message-status-sync.ts(+test), webhook/route.ts, route.test.ts, account-scope.test.ts (mock only).
Checks (relayed, see QA-003): typecheck pass; focused 107/107; suite 2167 pass / 1 pre-existing fail (T-014); changed-file lint pass. Status-only TS patch applied.
Pre-existing, not from T-003: failing `redeem-invitation-migration.test.ts` (migration 078 tables, T-014) and 1 lint error in `custom-worker.ts`.
Not tested: dev database, real Meta payload, handset. Nothing deployed; production, VPS, Garean, kill switch untouched.

## Checks run for T-000
Recorded in the final commit report: JSON validity, task-dependency consistency, markdown link targets, diff scope, secret scan. Application tests were not run (no app code changed).

## Known traps
- Supabase CLI in this repo is linked to production: never a plain `db push`.
- Handset tests redirect the test number's webhook; need owner approval and a cleanup afterwards (`docs/dev-webhook-tunnel.md`).
- Repo is public.

## Blockers
None for T-003. ChatGPT Work: read-only access verified (QA-001), write/push unverified, application tests not run by it. Codex access unverified (T-002).

## T-005 (in review)
Owner confirmed (from Meta's pricing page) free tier = free_customer_service/service/free_tier, regular after exhaustion; no migration 080. Implemented `reconcile.ts`, `reconcile-deps.ts`, `cron-pass.ts`, cron pass gated by `FOLLOWUP_RECONCILE_ENABLED`, 61 unit tests, all mocked. QA-011 (changes_required on 0d0b07c: coverage, decreased figure, immediate fail-closed) is recorded and fixed without a migration. Next action: independent re-review (record as QA-012); then owner decides the read-only live verification listed in PROJECT_STATUS.md and a dev check of the RPC. Do not start T-006.

## T-005 deferred, T-006 in review (latest)
Owner deferred T-005 (QA-012 changes_required, finding text not relayed: attach the reviewer report before resuming); reconciliation stays off (`FOLLOWUP_RECONCILE_ENABLED` unset), fail-closed preserved, no paid fallback. T-006 and T-007 no longer depend on T-005; T-008 (final acceptance) does. T-006 implemented: `set_order_stage` automation step (cap at proof_received, checked in app, validation, builder and SQL) and the `user_preferences` stop webhook (resume never clears). Next action: independent QA of T-006 (record as QA-013); then T-007 (UI) or resuming T-005 per the owner. No migration, nothing deployed, no real message.

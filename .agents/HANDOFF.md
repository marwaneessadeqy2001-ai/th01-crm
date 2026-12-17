# Handoff

Last updated: 2026-12-17 by Claude Code (PROJECT PAUSED; QA-023 recorded).

## PAUSED CHECKPOINT (latest, 2026-12-17)
Active editor: none. Project paused by the owner. Branch th01/setup-fixes; code unchanged since 7594433 (fixes) / a5fd304 (dry run).
**Completed:** T-007, T-006, T-015 done (dev scope); T-005 review (QA-020 PASS dev scope, reconciliation off); T-014 candidate 080 statically reviewed (QA-021) and dry-run on DEV 119/119 rolled back (QA-022), QA-023 PASS for dry-run evidence only.
**Pending:** (1) T-014: owner approval to add 080 as a real migration (copy from `.agents/patches/T-014-080-redeem-invitation.patch`, order after 079), apply to DEV via `--db-url`, run `npm test` and the deferred two-session concurrency test, independent QA; production only with approval. (2) T-005: owner-approved live read-only Meta check and DEV `quota_apply_reconciliation` check, then decision. (3) T-008 waits for T-005 done; planned only.
**Resume:** read AGENTS.md, PROJECT_STATUS.md, NEXT_TASK.md, this file; verify branch/HEAD; do not apply 080 or touch production without approval. Known test failure: `redeem-invitation-migration.test.ts` until 080 exists.

## T-014 DEV dry run, QA-022 (earlier)
Active editor: none. Owner accepted the QA-012/QA-013 supplements (ChatGPT Work, `.next/TH01-QA-7594433.md`) as replacements; recorded in QA_REPORT.md; T-006 and T-015 are `done` for development scope (release still needs T-005). T-014: `scripts/followups-dev/dry-run-080.mjs` ran the reviewed candidate inside a rolled-back DEV transaction: 119/119, rollback verified from a new connection (counts, functions, triggers, migrations, users identical). 080 is NOT in `supabase/migrations` and NOT applied anywhere; concurrency test deferred (needs a committed migration). **Exact next action:** independent QA of QA-022; owner decision to add 080 as a real migration and apply it to DEV (then production only with approval). T-005 live verification and T-008 gates unchanged.

## QA-020 / QA-021 (earlier)
Active editor: none. QA-020 PASS (dev scope) recorded; T-005 stays `review`, awaiting live verification. T-014: Codex's draft patch (`.next/T014-7594433/T014-review.patch`, migration 080) reviewed statically as QA-021: PASS, NOT applied (the patch was applied only to a scratch copy outside the repo to run the tests). Next: owner decides; before any apply, run the dev-DB dry run listed in QA-021 and keep the order after 078 and 079; consider the optional dependency guard. T-014 is not claimed or implemented by this session. No migration created, no database executed, nothing deployed.

## T-005 QA-019 fix (earlier, passed QA-020)
Active editor: none. QA-019 (changes_required on b46fa82) recorded in QA_REPORT.md: `blocking = true` whenever `notReached > 0` (cron skips follow-ups), and a per-minute rotation of the target list (`rotateTargets`) so slow accounts at the front cannot starve the rest; 5 new tests incl. cron orchestration. Targeted tests pass, tsc and eslint clean. Still open: reviewer's full QA-012 and QA-013 texts; live Meta check and dev RPC check (owner approval); T-015 and T-006 closure. T-008 not started. No migration, no database write, no live Meta, nothing deployed.

## T-005 resumed (earlier)
Active editor: none. QA-018 PASS (dev scope) for T-015; it stays `review` until the reviewer's full QA-013 report is attached (also needed for T-006). T-005 resumed by owner approval; QA-012 supplemental findings (4) recorded in QA_REPORT.md with the fix summary: exact period coverage (no lag assumption, future/incomplete rejected), unresolved accounts (no config, ambiguous, incomplete, unreadable token) are failures with account-wide evidence clearing and block if that fails, complete keyset pagination (empty-page stop, read error or >100 pages fails closed), time budget with reported not_reached. Concurrency reviewed: safe in the conservative direction, no migration. Reconciliation still off by default (`FOLLOWUP_RECONCILE_ENABLED` unset). Targeted tests 177 pass, tsc and eslint clean. **Exact next action:** independent review QA-019; the original QA-012 finding text still needs attaching; live Meta read-only check (exact period end is the main unknown) and a dev RPC check stay separate owner-approved steps. T-008 not started. No migration, no database write, no live Meta, nothing deployed.

## T-015 QA-017 fixes (earlier, passed QA-018)
Active editor: none. QA-017 (changes_required on 7ba57df) recorded in QA_REPORT.md with the fix summary: app-binding verdicts (`verifyAppBinding`: verified / rejected / unverifiable; `isSignedByAccountApp` unchanged for other paths) so a temporarily unverifiable ownership gives 503 on user_preferences while a confirmed wrong app stays final; one shared deadline (`src/lib/deadline.ts`) across account lookup, verification, backoff, contact lookup and RPC, checked before every attempt, in-flight steps abandoned, unfinished work gives 503. Targeted tests 876 pass, tsc and eslint clean (full suite not rerun). Exact next action: independent review QA-018. T-008 not started (needs T-005, T-006, T-015). No migration, no database write, no live Meta, nothing deployed.

## T-015 in review (earlier, superseded)
Active editor: none. T-007 is **done** (QA-016 PASS, development scope). T-015 (opt-out reliability, QA-013) is in `review`; owner exception: developed while T-006 is still in review (T-006 not closed). Changes: strict contact and account lookups (errors never look unmatched), opt-outs recorded before the webhook response with 3 bounded retries, 503 on persistent failure so Meta redelivers (idempotent SQL). Files: `src/lib/followups/user-preferences.ts`, `src/app/api/whatsapp/webhook/route.ts` (+ tests). Evidence and residual risks (no durable queue; signature-check outage counted final; whole-payload redelivery) in QA_REPORT.md under QA-016. Checks: tsc, eslint clean; npm test 2348 pass, 1 known fail (T-014). **Exact next action:** independent review QA-017; owner decides whether a durable queue migration is wanted. Not started: T-008 (needs T-005, T-006, T-015). No migration, no database write, no live Meta, nothing deployed.

## T-007 QA-015 fixes (earlier, now done)
Active editor: none. QA-015 (changes_required on 99b5562) recorded in QA_REPORT.md with the fix summary: settings writes now come from `settingsWrite` (save omits `enabled` and the safety fields; enable upserts enabled=true; disable updates only enabled), and the quota month is picked at render time from a ticking clock with reload on focus/visibility. 12 new tests. Checks: tsc, eslint clean; npm test 2334 pass, 2 fail (T-014; ai/usage load-dependent, passes alone). Not tested: component timers/listeners, real Supabase, two-browser manual check. Exact next action: independent review QA-016. No migration, no database write, nothing deployed.

## T-007 QA-014 fixes (earlier)
Active editor: none. QA-014 (changes_required on 8539266) recorded in QA_REPORT.md with the fix summary: opt-out defaults and comma editing, boolean RPC results (false = stale, never success, refresh), settings activation validated (disable saves stored settings only; plain save never changes enabled), current-month quota only. Logic lives in `src/lib/followups/ui-model.ts` (22 new tests); components call it. Checks: tsc, eslint clean; npm test 2326 pass, 1 known fail (T-014). Not tested: component-level wiring, browser re-check of settings. Exact next action: independent review QA-015. No migration, no database write, nothing deployed.

## T-007 in review (earlier, superseded by the section above)
Active editor: none. T-007 `review`: UI complete; responsive check at 320 and 375 (LTR, RTL, full and empty data, 6 views = 48 combinations) found no overflow, so no layout fix was needed. Evidence and limits: QA_REPORT.md QA-013 (implementer block, not a QA verdict). QA-013 itself (T-006 review) is recorded as relayed; the reviewer full text is still to be attached. tsc and eslint clean; npm test 2311 pass, 1 known fail (T-014).
**Exact next action:** independent review of T-007 (record as QA-014). Then T-015 (opt-out reliability, release-blocking), then T-008 (also needs T-005). No migration, nothing deployed, no real message.

## WIP CHECKPOINT (historical) 2026-12-17 (Claude Code) — T-007 UI in progress, resume here
Active editor: none (released). T-007 status `in_progress`; T-005 `changes_required` (deferred, release-blocking); T-006 accepted for continued development (QA-013), release-blocking issue tracked as T-015 (opt-out reliability: contact-lookup DB errors can look unmatched; failed opt-out writes only logged, no guaranteed recovery). QA-013 text transcribed from the owner message; not yet written into QA_REPORT.md.
**T-007 done so far (uncommitted before this WIP commit, now in it):** pure model `src/lib/followups/ui-model.ts` (+17 tests pass); components in `src/components/followups/` (types, status-badge, job-card, settings-panel, quota-panel, rule-editor, rules-panel, tasks-panel, activity-panel, followups-view, followups-page, order-followups); route `src/app/(dashboard)/followups/page.tsx`; nav (sidebar, header, middleware protectedPaths); OrderDialog now embeds OrderFollowups; full `Followups` i18n namespace in en/es/pt/ko (223 keys, parity script OK); dev-only mock preview `src/app/dev-preview/followups/` (404 in production).
**Checks run:** tsc clean; eslint clean on changed paths; vitest i18n + middleware + ui-model: 76 pass. Full suite NOT re-run since 1d1645d (then 2292 pass, 2 known failures: T-014 redeem-invitation, ai/usage load-dependent).
**Visual check:** 1280 desktop + RTL looked fine via headless Chrome. Narrow widths NOT verified: headless `--window-size` below ~500 gives a cropped wide layout (content looked cut off at 320/375). Real check needs CDP viewport emulation: script `cdpshot.cjs` was written in the session scratchpad but not run (owner stopped work). Possible real overflow at 320: tabs row / banners; a min-w-0 / overflow-x-clip fix was already applied in followups-view.tsx but unverified.
**Not done:** component tests for React parts; QA-013 entry in QA_REPORT.md; T-015 entry in TASK_QUEUE.json (added in this checkpoint as pending); T-008 depends on T-015; PROJECT_STATUS.md T-007 result; screenshots for owner.
**Exact next action:** 1) `npm run dev`, open `/dev-preview/followups?tab=rules` (also `tab=activity|settings|tasks|overview|order`, `dir=rtl`, `empty=1`) and check at 375 and 320 using browser devtools device mode; fix any overflow. 2) Run `npx tsc --noEmit`, eslint on changed paths, `npm test`. 3) Add QA-013 to QA_REPORT.md, update PROJECT_STATUS.md, set T-007 to `review`, commit, push. No migration, no production, no real Meta calls, follow-ups stay disabled by default.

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

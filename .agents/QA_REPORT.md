# QA Report

Independent findings only. Implementers record test results in HANDOFF; a reviewer who is not the implementer records the verdict here.

## Entry template
```
### QA-NNN — <task id> — <reviewer> — <date>
Commit reviewed: <hash>
Verdict: pass | changes_required | blocked
Evidence (commands + results, exact):
Regressions:
Not tested:
Unresolved defects:
```

## Reports
### QA-000 — T-000 coordination setup — ChatGPT Work — 2026-12-15 (transcribed by Claude Code from the owner's instruction)
Commit reviewed: 0be992f
Verdict: **changes_required**
Findings (summarised from the review as relayed by the owner; the original message is not stored in the repository):
1. T-001 depended on T-000 while T-000 needs ChatGPT Work to complete QA: bootstrap conflict.
2. A read-only reviewer had no workflow that avoids unauthorized queue/handoff edits.
3. `.dev.vars` and `.dev.vars.*` were not gitignored.
4. `.agents/PROJECT_STATUS.md` duplicated project state instead of pointing to the canonical files.
5. Task ordering did not clearly align with `NEXT_TASK.md`.
6. ChatGPT Work access evidence was not recorded.
Access evidence reported by ChatGPT Work: local repository read access verified; Git inspection verified; source inspection verified; write access and push **unverified**; Vitest execution **blocked** by its strict read-only mode before tests started (so no test result exists from this reviewer).
Resolution: addressed in the correction commit that follows 0be992f (see `git log`). **T-000 stays in `review`** (review_status `changes_applied_pending_reverification`) until an independent re-verification; this correction is not self-approved.

### Known evidence from earlier work (not independent QA, from PROJECT_STATUS.md)
- Migration 078 dev dry run: 84/84 checks, rolled back, repeated after apply.
- Quota concurrency: 12 connections vs limit 5 granted exactly 5.
- Not run after 078: unit suite (no app code changed). Concurrent `claim` of one job and signed-in staff functions untested.

### QA-001 — T-000 re-verification and T-001 read-only access — ChatGPT Work — 2026-12-15 (transcribed by Claude Code from the owner's instruction)
Commit reviewed: 81641c9ead4fe8559a48810ffc15f6e8d6b0b90e (the QA-000 correction commit, which follows 0be992f)
Verdict: **T-000 PASS. T-001 PASS for read-only workspace access only.**
Evidence reported by the reviewer:
- Correct branch and clean working tree.
- 14 unique tasks, valid JSON, no dependency cycles.
- 8/8 canonical reference targets verified.
- Git diff check passed.
- Limited secret scan found no matches.
- All blocking QA-000 findings resolved.
- Shared workspace, Git and source inspection verified.
Not verified / not run: write access and push (unverified); application tests (not run).
Unresolved defects: none reported.
Status changes applied per protocol: T-000 `review` -> `done`; T-001 `pending` -> `done` with scope limited to read-only access. T-002, T-003 and Q-004 unchanged.

### QA-002 — T-003 status webhook pricing — ChatGPT Work — 2026-12-15 (transcribed by Claude Code from the owner's instruction)
Commit reviewed: e1c6563628382ad83dc0be8088eb91a50fd8305f
Verdict: **changes_required**
Finding: Late-pricing / quota-accounting issue (as relayed by the owner; the reviewer's full text is not stored in the repo): pricing that arrives after the status was already applied, or on a status that cannot advance the row, is dropped (the limitation the implementer documented). The 078 trigger counts a free-tier delivery only when the row is delivered/read with pricing_subtype = free_tier and quota_counted_at is null, so a delivery whose pricing arrives late is never counted and free-tier quota is under-counted. Fix not started; the exact fix design is for the next implementer, checked against the reviewer's findings.
Not re-run by the transcriber: no tests (owner instruction: usage nearly exhausted).

### QA-003 — T-003 TypeScript (status-only patch) — Claude Code — 2026-12-15
Reviewed: T003-status-only.patch against e8481f9 (static review only; no tests run by this reviewer; patch applied unchanged and committed in the checkpoint after e8481f9).
Verdict: **TypeScript PASS** (no blocking defects). **T-003 as a whole is NOT complete**: the SQL 079 draft is `changes_required`.
Verified by reading: pricing failures (returned or thrown) cannot block status writes; guarded transitions give no duplicates; fan-out and broadcast mirror keep running because nothing throws; late/partial pricing filled per null column; parked evidence retained on status failure; tests cover these.
Test evidence relayed by ChatGPT Work (not re-run by Claude Code): typecheck PASS; changed-file lint PASS; 107/107 focused tests PASS; full suite 2167 passed, 1 pre-existing failure (T-014).
Non-blocking TypeScript limitations:
- If a transport error hides a commit that succeeded, that one message.status_updated fan-out is lost (never duplicated).
- No route-level test that broadcast/fan-out continue after a pricing failure (holds because nothing throws).
- On a database without 078, each priced status logs a failed pricing write (noise).
- Per-column pricing fill is not atomic and can combine evidence from different events (type from one, subtype from another).
SQL 079 findings (draft patch kept locally, not committed):
- BLOCKING (079 draft, QA-003b): count_late_free_delivery() uses RAISE EXCEPTION / STRICT in a BEFORE UPDATE trigger, so missing whatsapp_config, blank phone, NULL delivered_at (all messages delivered before 078) or a quota-row account mismatch aborts the whole message UPDATE, losing the status advance. 078's trigger swallows errors (EXCEPTION WHEN OTHERS); 079 must do the same: skip the count, RETURN NEW, RAISE WARNING.
- Dry run must add cases: NULL delivered_at, no whatsapp_config, account mismatch (each: UPDATE succeeds, no count), plus concurrent duplicate pricing on separate connections and a month boundary.
- Non-blocking SQL: late pricing_type = free_entry_point does not confirm the CTWA window; late pricing is not propagated to followup_jobs (both conservative). Trigger order relies on the alphabetical name messages_count_late_free < messages_track_delivery; document it. 078 pre-existing: its error handler can leave quota_counted_at set after a rolled-back increment (under-count).

### QA-004 — T-003 SQL 079 checkpoint — independent reviewer (relayed by the owner) — 2026-12-17 (transcribed by Claude Code)
Commit reviewed: 09a3236
Verdict: **changes_required** before DEV execution
Findings:
1. `dry-run-079.mjs` timezone fixture is wrong: Africa/Casablanca was UTC+0 on 2001-01-31, so 22:30Z and 23:30Z are both January (verified by the reviewer with Node Intl).
2. `concurrency-079.mjs` cleanup: deletes a whole year of quota rows; must track and clean only test-owned fixtures, handle partial connection failures, wait for all concurrent operations to settle, and fail if cleanup leaves unexpected records.
Scope: 078 to stay unchanged; 079 to be preserved unless a further defect is identified.
Not tested: no database execution.

Implementer response (Claude Code, not a QA verdict): both findings confirmed and fixed in the commit after 09a3236; re-review pending. 079 and 078 unchanged.

### QA-005 — T-003 SQL 079 scripts re-review — independent reviewer (relayed by the owner) — 2026-12-17 (transcribed by Claude Code)
Commit reviewed: bfef8fe
Verdict: **PASS**. Both QA-004 script findings resolved.
Owner decision relayed with it: approval for the DEV-only transactional dry run of 079 only. No permanent apply, no concurrency run, no production, VPS, Garean or T-004.

### QA-006 — T-003 SQL 079 dev evidence — independent reviewer (relayed by the owner) — 2026-12-17 (transcribed by Claude Code)
Evidence reviewed: dev dry run 29/29 (rolled back), apply of 079 to dev, concurrency 6/6 (commits 93ef84a and earlier).
Verdict: **PASS**. T-003 closed. Owner decision relayed with it: push the pending checkpoints; T-004 approved.

### QA-007 — T-004 follow-up runner — independent reviewer (relayed by the owner) — 2026-12-17 (transcribed by Claude Code)
Commit reviewed: 00cd5b0
Verdict: **changes_required**
Blocking finding: early delivery webhook race. `runner.ts` persisted the outbound message before `followup_record_result` linked the job to its wamid, and `persistBotMessage()` does not call `applyPendingMessageStatuses()` (unlike `send-message.ts`). An early delivered/read/failed webhook could stay parked, or be processed before the job was linked.
Required: safe correction; accepted sends recorded without resend; parked statuses replayed; job delivery status and quota reservations consistent; persistence failures never resend; no duplicate delivery side effects; regression tests for early webhook before persistence and before job linking; targeted tests and the fake-Meta E2E on isolated DEV fixtures; no new migration.

Implementer response (Claude Code, not a QA verdict; re-review pending): fixed in the commit after 00cd5b0. After Meta accepts: (1) `followup_record_result` links the job to the wamid, (2) the messages row is inserted (idempotent: a retry after a lost reply cannot create a second row), (3) parked statuses are replayed with `applyPendingMessageStatuses`, each step retried once on its own. A delivery webhook then either parks (before the row) and is replayed, or updates the row and 078 finds the linked job. Recording is retried once and, if it still fails, the row is stored and replayed anyway; `settle` closes the job as unknown, never resent. Evidence: 33 unit tests (runner order and failure modes) and fake-Meta E2E 33/33 (twice), including delivered before the row, after linking and before the row, after the row and before the replay, the same status at two points, delivered then read, failed before the row, storage failure and duplicate persist. The 6 webhook-timing E2E tests fail on 00cd5b0's runner and pass on the fix (checked). No migration, no production, no real Meta call.

### QA-008 — T-004 QA-007 fix — independent reviewer (relayed by the owner) — 2026-12-17 (transcribed by Claude Code)
Commit reviewed: dfa31aa
Verdict: **changes_required** (one remaining blocking issue; the main QA-007 race is fixed)
Finding: `applyPendingMessageStatuses()` can log database errors and return `[]` instead of throwing, so the runner's retry wrapper treats some failed replays as successful.
Required: backward-compatible explicit replay result or optional strict mode; preserve manual-send behaviour; distinguish "no pending statuses" from a DB failure; retries never resend or duplicate effects; regression tests with returned Supabase errors (not only thrown exceptions); targeted tests and isolated fake-Meta E2E; no migration.

Implementer response (Claude Code, not a QA verdict; re-review pending): fixed in the commit after dfa31aa. New `replayPendingMessageStatuses()` returns `{ advanced, pending, failures }`: `failures` is empty for "nothing parked" and lists every returned error (parked-status lookup, message lookup, status write, pricing fill, clearing applied rows) or an unapplied status (message row not found). `applyPendingMessageStatuses()` is now a thin wrapper returning `.advanced`: same return values, same logs, so the manual send path and webhook are unchanged. The runner's replay step throws on any failure, so its one retry is real; a repeat is safe (guarded transitions, pricing only fills empty columns, evidence kept until applied) and never resends. Evidence: 8 new replay unit tests with returned errors, 3 wiring tests for `deps.ts`, 2 new fake-Meta E2E tests with a real client whose parked-status reads return `{ error }` (one retried to success: delivered, counted once; one persistent: reported, job linked, parked status kept, no resend, later replay completes it once). Existing 30 status tests unchanged and passing; E2E 35/35; with the throw removed from `deps.ts`, 3 of the new tests fail. No migration, no production, no real Meta call.

### QA-009 — T-004 QA-008 fix — independent reviewer (relayed by the owner) — 2026-12-17 (transcribed by Claude Code)
Commit reviewed: cca22ee
Verdict: **changes_required** (one specific remaining defect)
Finding: in `replayPendingMessageStatuses()` pricing-fill failures were recorded in `failures`, but the parked rows were still deleted because cleanup only checked `statusFailed`; the retry then found nothing and pricing evidence could be lost for good.
Required: keep parked evidence whenever any replay write is incomplete, pricing included; extend the pricing failure test (first replay fails and keeps the evidence, second restores pricing, third is a no-op, no duplicate status or quota effects); targeted tests and fake-Meta E2E; no unrelated changes or migrations.

Implementer response (Claude Code, not a QA verdict; re-review pending): fixed in the commit after cca22ee. Cleanup now also stops when `failures` is non-empty (at that point every entry is a write failure; lookup failures have already returned). Evidence: the pricing unit test extended as requested, plus a variant where the status advances and only the pricing write fails (status reported once, pricing restored on retry, nothing advanced twice); 2 fake-Meta E2E tests where a real client's pricing writes return `{ error }` (one recovered by the runner's retry: delivered once and the late free-tier delivery counted once by 079; one persistent: parked pricing kept, count 0, a later replay restores it, a third is a no-op, counted exactly once, no resend). Restoring the old cleanup condition fails 4 of these tests. Unit 39 + follow-up 36 pass; E2E 37/37; dev clean afterwards. No migration, no unrelated change.

### QA-010 — T-004 QA-009 fix — independent reviewer (relayed by the owner) — 2026-12-17 (transcribed by Claude Code)
Commit reviewed: 2a489cc
Verdict: **PASS**. T-004 done for development scope (not deployed, no real Meta, no handset). Owner decision relayed with it: begin T-005 development only.

### QA-011 — T-005 pricing analytics reconciliation — independent reviewer (relayed by the owner) — 2026-12-17 (transcribed by Claude Code)
Commit reviewed: 0d0b07c
Verdict: **changes_required**
Findings (reproduced locally with mocked inputs): (1) a monthly point covering one second from month start was accepted as verified; (2) a response of 80 free messages was accepted after a previous Meta figure of 900 (078 keeps the higher number but refreshes freshness); (3) a failed reconciliation does not invalidate earlier fresh evidence (078 trusts it for 36 h) and the cron ran follow-ups before reconciliation.
Required: complete period coverage allowing only documented delays; read previous meta_reported_free and reject unexplained decreases; a quota read error is never zero; failed or ambiguous reconciliation cannot authorize uncertain follow-ups; isolation and idempotency kept; regression tests for all; decide whether immediate fail-closed needs a migration.

Implementer response (Claude Code, not a QA verdict; re-review pending): fixed in the commit after 0d0b07c, no migration. (1) Every row must share one period that ends within MAX_REPORTING_LAG_SECONDS (3600, an ASSUMPTION: the docs read state no reporting delay; too small only fails closed; to be confirmed live) of the end we requested. (2) `readQuota` now returns meta_reported_free; a lower free-service volume is rejected (`decreased_free_volume`). (3) `readQuota` throws on a database error (also the settings/config reads in `listTargets`); an error is a failure, Meta is not asked. (4) **Migration decision: not needed.** service_role already has ALL on messaging_quota, and 078 reads `reconciled_at IS NULL` as quota_uncertain at claim time. Every failed attempt therefore clears `reconciled_at` of that account's phone and month with one scoped UPDATE (`invalidate`; `meta_reported_free` untouched, idempotent), so 078 blocks immediately. If the clear fails, or the pass cannot run (targets unreadable, unknown zone, crash), the summary is `blocking`. (5) New `cron-pass.ts` runs reconciliation BEFORE follow-ups and skips the follow-up pass while blocking. Residual: a claim that already passed the freshness check keeps going (claims are not revoked); an account without a connected WABA is not reconciled and its evidence ages out on 078's own 36 h. Evidence: 61 unit tests (17 new for these findings; the 3 fixes removed fail 11 tests).

### QA-012 — T-005 QA-011 fix — independent reviewer (relayed by the owner) — 2026-12-17 (transcribed by Claude Code)
Commit reviewed: 0834f18
Verdict: **changes_required, findings UNRESOLVED.** The owner temporarily deferred T-005 (reconciliation stays disabled, fail-closed behaviour preserved, no paid fallback). The reviewer's finding text was not part of the message relayed to Claude Code, so it is not transcribed here; the reviewer's own QA-012 report is the source and must be attached before T-005 is resumed.
Owner decision: T-006 and T-007 may be developed independently of T-005. **T-005 stays mandatory before production release and final acceptance** (T-008 now depends on it).

### QA-013 — T-006 order-stage step and opt-out webhook — independent reviewer (relayed by the owner) — 2026-12-17 (transcribed by Claude Code)
Commit reviewed: 1d1645d
Verdict (as relayed): T-006 accepted for continued development, **not final**. Release-blocking findings are tracked as T-015: (1) a contact-lookup database error can look like an unmatched contact; (2) a failed opt-out write is only logged, with no guaranteed recovery (retry or queue).
Not transcribed: the reviewer's own QA-013 text was relayed only as this summary (it is also the source for the T-015 acceptance criteria). Attach the reviewer's full report here before T-006 or T-015 is set to `done`.
Owner decision: T-007 (UI) may proceed; T-015 is mandatory before T-008 and production release.

#### T-007 implementer verification, 2026-12-17 (Claude Code; NOT a QA verdict, T-007 awaits independent review)
Commit: the one following 3ced012. Widths 320 and 375, LTR and RTL, full mock data and empty state, tabs overview / rules / tasks / activity / settings / order: 48 combinations, checked with Chrome DevTools Protocol viewport emulation (mobile mode) against the dev-only mock route `/dev-preview/followups`. Result: document scrollWidth equals viewport width in all 48; no element sticks out of the viewport outside a clipping or scrolling container. Screenshots of 320 LTR order, 320 RTL rules, 320 RTL empty rules and 320 settings were read by eye: no clipping, wrapping and spacing readable, tap rows intact, empty states present.
Observations (not defects): the tab bar scrolls horizontally on purpose, so at 320 the last tab is partly cut until scrolled; the RTL runs flip layout and alignment but still show English text because only en/es/pt/ko exist, so Arabic text shaping was not exercised; punctuation sits on the visual left in RTL for the same reason. No layout fix was needed; the earlier `min-w-0` / `overflow-x-clip` change in followups-view.tsx was sufficient.
Checks: `npx tsc --noEmit` clean; eslint clean on src/components/followups, src/lib/followups, src/app/dev-preview, the followups route; `npm test`: 2311 pass, 1 fail (the known T-014 `redeem-invitation-migration`; `ai/usage` passed this run).
Not tested: React component tests (none written), real device or Safari, a logged-in dashboard page with real data, dark/light comparison beyond the dark preview, handset, any real Meta call. No migration, nothing deployed.

### QA-014 — T-007 Smart Follow-ups UI — independent reviewer (relayed by the owner) — 2026-12-17 (transcribed by Claude Code)
Commit reviewed: 8539266
Verdict: **changes_required.** Four findings: (1) `DEFAULT_SETTINGS.optout_keywords` was `[]`, so a first save could override migration 078's default opt-out keywords; keywords must stay safe and be editable as comma-separated text. (2) `followup_cancel_job`, `followup_resolve_unknown` and `followup_task_complete` return BOOLEAN but the UI checked only `error`; `false` must not show success, in the dashboard and the order dialog, and stale data must refresh. (3) Settings activation bypassed `validateSettings`; activation must be blocked on invalid settings while disabling stays possible without saving invalid or unrelated draft edits. (4) The quota panel showed the latest available period instead of the current account-time-zone month; previous-month evidence must never look current and missing data must be handled safely.

Implementer response (Claude Code, not a QA verdict; re-review pending as QA-015), fixed in the commit after 8539266, no migration, no database write:
1. Defaults now `BASE_SETTINGS` in `ui-model.ts`, tested equal to the 078 column defaults (parsed from the SQL). The keyword field keeps its raw text and parses on change (`parseKeywords`: Latin and Arabic commas, trim, no blanks or repeats), so a trailing comma can be typed. An empty list is a new validation error (`keywords`), so the defaults can never be replaced by nothing.
2. `rpcOutcome`: only `data === true` is success; `false`, `null` or missing data is "stale": no success toast, an "already handled" message, and a reload. Applied in the dashboard (`run(..., boolResult)`) for cancel, resolve and task-complete, and in the order dialog.
3. `planSettingsSave(stored, draft, 'save' | 'enable' | 'disable')` is the only way the panel writes. Enable needs a valid draft (the switch shows "fix the settings" otherwise; the dashboard handler re-validates before any enabling write). Disable saves the STORED settings with `enabled=false`, so invalid or unrelated draft edits are not written. A plain save keeps `enabled` as stored, which also closes a related hole: a stale draft saved after disabling could have switched follow-ups back on without the confirmation. The "unsaved edits" check ignores `enabled`.
4. `selectCurrentQuota` / `currentQuotaPeriod` mirror `followup__period` (month in the account time zone, via Intl). Only rows of that period are shown; none means the existing "uncertain / no data" state. An unusable time zone gives no rows.
Evidence: 22 new regression tests in `ui-model.test.ts` (ui-model 39); i18n parity passes (new keys in en/es/pt/ko); tsc clean; eslint clean on changed paths; `npm test` 2326 pass, 1 known fail (T-014 redeem-invitation). Not tested: React-level wiring (no component test setup; the behaviour is in tested pure functions, the components only call them), browser re-check of the settings screen after this change, real database or RPC calls.

### QA-015 — T-007 QA-014 fix — independent reviewer (relayed by the owner) — 2026-12-17 (transcribed by Claude Code)
Commit reviewed: 99b5562
Verdict: **changes_required.** Two defects reproduced locally: (1) stale-tab reactivation: Tab A loads enabled=true, Tab B disables, Tab A saves an unrelated setting and the full upsert writes enabled=true again; ordinary saves must omit `enabled`, only explicit enable/disable may change it, first-row creation must be safe, disable must update only `enabled`. (2) Month rollover: `selectCurrentQuota` filtered only at load, so a tab open across the month boundary kept showing last month's evidence as valid; the period must be re-evaluated while open and refreshed on visibility or focus.

Implementer response (Claude Code, not a QA verdict; re-review pending as QA-016), fixed in the commit after 99b5562, no migration, no database write:
1. `settingsWrite(intent, next, accountId)` in `ui-model.ts` is the only source of settings payloads. Save: upsert of the editable fields only, no `enabled` (a first row takes the column default, false). Enable: upsert of the editable fields plus `enabled: true` (also creates a first row). Disable: `update({ enabled: false })` filtered by account, nothing else. The reconciliation safety fields (`quota_requires_reconciliation`, `quota_max_reconcile_age_hours`) are no longer written by the UI at all. The panel passes the intent and the page handler builds the call from the plan; invalid settings are refused for save and enable.
2. The page keeps the loaded quota rows and picks the current account-time-zone month at render time from a `now` state that ticks every 30 s; `visibilitychange` and `focus` also refresh `now` and reload data (skipped when hidden or when a load ran within 5 s). After rollover with no new row, the panel shows "uncertain / no data".
Evidence: 12 new tests in `ui-model.test.ts` (41 in file): the exact stale-tab sequence replayed against an emulation of upsert/update column semantics (ends disabled, other edit kept), asserted payload keys for save/enable/disable, first-row creation for each intent, safety fields not overwritten, rollover of the same rows across a UTC and an Asia/Tokyo boundary, uncertain state after rollover. tsc clean; eslint clean on changed paths; `npm test` 2334 pass, 2 fail (T-014 redeem-invitation; `ai/usage` truncation, load-dependent, 4/4 pass alone). Not tested: the component timers and focus listeners themselves (no component test setup; the logic they call is tested), real Supabase calls, a two-browser manual check.

### QA-016 — T-007 QA-015 fix — independent reviewer (relayed by the owner) — 2026-12-17 (transcribed by Claude Code)
Commit reviewed: c81d2fc
Verdict: **PASS, development scope.** Independent mocked Supabase payload checks passed for disable, stale-tab save and explicit enable. Month rollover passed in UTC, Tokyo and New York. Not tested by the reviewer: browser timers, a real database. T-007 is `done` for development scope (not deployed). T-005 remains mandatory before production release.

### T-015 implementer evidence, 2026-12-17 (Claude Code; NOT a QA verdict; QA-017 pending)
Owner approved T-015 development although T-006 is still in review (documented dependency exception; T-006 is not closed by this).
QA-013 findings and fixes, no migration, no database write:
1. A lookup error looked like an unmatched contact (shared `findExistingContact` returns null on error; the webhook also treated a failing account lookup as an unknown number). Now: strict contact lookup inside `user-preferences.ts` (phone variants or business-scoped id; any returned or thrown error is a failure), and a strict account lookup in the webhook that separates database error (retry) from no account or failed signature (final).
2. A failed write was only logged. Now: opt-outs are recorded BEFORE the webhook responds, each entry is retried up to 3 times (150 ms, 450 ms; 8 s budget), and anything still failing answers 503 so Meta redelivers the notification. Everything else in the payload keeps the ack-first flow (user_preferences changes are removed from it). A redelivery or retry repeats the identical call: `followup_opt_out_set` is ON CONFLICT DO NOTHING and job cancellation only touches live jobs, so no duplicate opt-out, event or effect.
Tests (mocked failures): 9 unit tests (phone lookup error, user-id lookup error after a phone miss, transient lookup error, transient write error with the identical call, permanent write error, deadline, mixed entries) and 5 route tests (transient write retried then 200, persistent write 503 then redelivery 200 with one call, persistent contact lookup 503 with no write, account lookup error 503 versus unknown number 200, real unmatched 200). tsc clean; eslint clean on changed paths (one older unused-import warning in route.ts, not from this change); `npm test` 2348 pass, 1 fail (known T-014).
Residual (stated, not hidden): (a) there is no durable queue; recovery after exhausted retries depends on Meta redelivering the 503. An outage longer than Meta's redelivery window can still lose a stop. A queue table would be a migration and lives in the same database that is failing, so it helps little; the practical mitigation is an alert on 503s from this webhook. Not added; owner decision. (b) A signature check that cannot reach Meta ("could not confirm which app") still counts as final, because it shares `isSignedByAccountApp` with every other webhook path (out of scope). (c) A 503 makes Meta redeliver the whole delivery, so other changes in that same payload are processed again and rely on their existing idempotency (message-id dedup, guarded status transitions); user_preferences notifications normally arrive alone. Not tested: a real Meta redelivery, a real database, handset.

### QA-017 — T-015 opt-out reliability — independent reviewer (relayed by the owner) — 2026-12-17 (transcribed by Claude Code)
Commit reviewed: 7ba57df
Verdict: **changes_required.** (1) App binding: a confirmed wrong-app signature must be told apart from ownership that is only temporarily unverifiable; the latter must be a retryable failure for user_preferences; signature and tenant verification never bypassed; unrelated paths unchanged. (2) Deadline: an independent mocked reproduction showed attempts starting after the deadline expired; one shared budget must cover account lookup, verification, backoff, contact lookup and the RPC, be checked before every attempt (including the first attempt of later entries), bound in-flight operations where possible, and give 503 for unfinished opt-outs.

Implementer response (Claude Code, not a QA verdict; re-review pending as QA-018), fixed in the commit after 7ba57df, no migration, no database write, no live Meta:
1. `verifyAppBinding()` in `app-binding.ts` returns `verified` / `rejected` / `unverifiable`. Rejected (final) = Meta says the token is not that app's, a recent rejection, or an undecryptable stored token. Unverifiable = Meta's answer did not settle it (network error, timeout, non-conclusive reply). `isSignedByAccountApp` is now `verifyAppBinding(...) === 'verified'`, so every other path behaves exactly as before. In the user_preferences path, unverifiable gives a 503 (Meta redelivers) and rejected stays a 200 with nothing recorded. The signature check itself (401) and the tenant resolution are untouched.
2. One budget (`src/lib/deadline.ts`: `msLeft`, `withDeadline`) for the whole step, passed to account lookup, binding verification (including its two Meta requests, whose timeouts are capped to the time left, and the binding-cache write), each contact lookup, the RPC and the backoff. Checked before EVERY attempt including the first of each later entry and before each change in the payload; a pause is not started if it would end after the deadline; a step still running at the deadline is abandoned (the idempotent write may still finish, and the redelivery repeats it safely). Entries or changes not finished count as failed, so the webhook answers 503.
Evidence (targeted runs only, full suite not rerun): user-preferences unit 20 (4 new: expired deadline starts nothing, shared budget with slow failing calls and 10 attempts allowed, a later entry's first attempt refused, hung request abandoned, no pause past the deadline; the old "stops retrying" test was corrected: an expired deadline now means zero calls, not one), route tests with two Meta apps (unverifiable 503 then redelivery 200 with one write; confirmed wrong app 200 and nothing recorded; bad signature 401) and a shared-budget route test (spent in the first change, second change not started, 503), `deadline.test.ts` 5. whatsapp, webhook and followups targeted suites: 876 pass. tsc clean; eslint clean on changed paths (one older unused-import warning in route.ts). Residual: a decrypt failure is treated as final (a stored-token problem, not temporary); the abandoned request of a timed-out step is not cancelled at the database, which is safe only because every step is idempotent. Not tested: a real Meta call or redelivery, a real database.

### QA-018 — T-015 QA-017 fix — independent reviewer (relayed by the owner) — 2026-12-17 (transcribed by Claude Code)
Commit reviewed: 762f762
Verdict: **PASS, development scope.** Independent mocked checks passed for deadline expiry, subsequent entries, hung requests and app-binding verdicts. The QA-013 documentation requirement stays: the reviewer's full QA-013 report must still be attached to QA-013 before T-006 or T-015 is formally closed (T-015 therefore stays `review`, not `done`).
Owner decision relayed with it: resume T-005 development.

### QA-012 supplemental — T-005 reconciliation — independent reproduction against the unchanged code (relayed by the owner) — 2026-12-17 (transcribed by Claude Code)
Findings (reproduced by the reviewer with mocks): (1) a one-second reporting period was accepted 30 minutes into the month; (2) a future reporting end was accepted; (3) missing configuration and undecryptable tokens silently omitted accounts without blocking; (4) with 51 eligible accounts only 50 were processed and follow-ups still ran. Required: fix all four together; complete coverage, no undocumented lag assumption, reject future or incomplete periods, never omit eligible accounts, deterministic complete pagination, fail closed when account coverage is uncertain, keep account isolation and idempotency, review concurrent reconciliation, keep reconciliation disabled by default. The original QA-012 finding text is still not attached (see QA-012 above).

Implementer response (Claude Code, not a QA verdict; re-review pending as QA-019), no migration, no database write, no live Meta, reconciliation still off by default:
1+2. `verifyAnalytics` now requires EXACT coverage: every point starts at the local month start and ends exactly at the end of the period requested (now). Later = `future_period` (the end-of-month end, which the old fixtures used, is now rejected), earlier = `incomplete_coverage`. `MAX_REPORTING_LAG_SECONDS` and the lag assumption are removed; nothing about Meta's reporting delay is assumed. If live Meta returns other bucket ends, the pass fails closed with those reasons and the owner decides from the observed payload.
3. `listTargets` returns `{ targets, unresolved }`: every eligible account (enabled, reconciliation required) is exactly one of them. No connected config, ambiguous (several) configs, incomplete config and an unreadable token are `unresolved` with a reason (never the token). Each is a failure: its earlier evidence is cleared account-wide (`invalidateAccount`: one column, scoped to that account), so 078 blocks it as quota_uncertain; if that clear fails the pass is `blocking` and the cron skips follow-ups.
4. Keyset pagination over the unique `account_id` (page 50, ordered, `gt` cursor), one batched config read per page (was one per account), and it continues until an EMPTY page, so a server that caps rows below the page size cannot truncate it. Any page or config read error, or exceeding 100 pages, makes the listing throw: coverage uncertain, `list_targets_failed`, blocking.
Also: a per-pass time budget (45 s); targets it does not reach are reported (`notReached`, outcome `skipped: not_reached`), never hidden. Their evidence is still only trusted by 078's age rule (36 h).
Concurrency review (no code change needed, no migration): two overlapping passes are safe in the conservative direction. `quota_apply_reconciliation` keeps the HIGHER `meta_reported_free` (GREATEST), snapshots are upserts, and `reconciled_at` is the fetch time, so a slower older pass can only record an older freshness, never a newer one. A failing pass clearing `reconciled_at` while another succeeded only makes the account blocked until the next pass; a success after a clear re-establishes verified evidence. A new account enabled during a scan has no evidence (NULL) and is blocked by 078 anyway. Cost of overlap is duplicate Graph calls only. Not added: a cross-instance lock (would need a migration; the cron runs on one schedule); the owner can decide if wanted.
Evidence: reconcile.test.ts 67 (new: 30-minute one-second point, request-end equality, future/end-of-month end, disagreeing rows, unresolved accounts cleared and blocking, per-account scoping, not_reached budget, disabled-by-default env check) and new reconcile-deps.test.ts 8 (51 accounts all listed in order; 130 accounts with a server row cap of 20; ineligible accounts and cross-account configs excluded; read error on page 2 and config error fail the whole listing; more than 100 pages blocks follow-ups; none/undecryptable/duplicate/incomplete config listed with reasons and cleared per account only; failed clear is blocking). Targeted followups and automations suites: 177 pass. tsc clean; eslint clean on src/lib/followups. Full suite not rerun. Not tested: real Graph responses (the exact-end assumption is the main live unknown), a real database or the RPC on dev.

### QA-019 — T-005 QA-012 supplemental fix — independent reviewer (relayed by the owner) — 2026-12-17 (transcribed by Claude Code)
Commit reviewed: b46fa82
Verdict: **changes_required.** All four previous findings passed independent QA. Remaining: when the 45 s budget expires, `notReached` accounts keep their previous evidence and follow-ups can still run. Required: `blocking = true` whenever `notReached > 0`; prevent systematic starvation across repeated runs; regression tests for cron orchestration.

Implementer response (Claude Code, not a QA verdict; re-review pending as QA-020), no migration, no database write, no live Meta, reconciliation still off by default:
1. `runReconciliation` sets `blocking = true` whenever `notReached > 0`, so `runCronPasses` skips follow-ups (`quota_reconciliation_unsafe`).
2. Starvation: the pass no longer always starts at the same account. `rotateTargets` rotates the (account_id ordered) list by `floor(minute) mod N`: stateless, deterministic for a given clock, a pure permutation (nothing added, dropped or repeated). Slow or failing accounts at the front therefore cannot use the budget on every run; every account leads a run in turn, and an account reconciled in the last 6 h is skipped cheaply on the next one. Residual: if the budget is too small for the whole set even when everything is slow, follow-ups stay blocked and every pass reports `notReached` (loud, fail closed); raising the budget or capacity is then the fix.
Evidence (targeted only): reconcile.test.ts 5 new tests: blocking with nothing failed, cron orchestration with a real `runReconciliation` (follow-ups not called, summary shows notReached) and the inverse (complete pass within budget runs follow-ups once), rotation is a permutation over 20 clocks, six consecutive minutes make all six accounts lead a run; the older budget test now also asserts blocking. followups + automations targeted: pass; tsc clean; eslint clean. Not tested: real Graph latency, a real cron run.

### QA-020 — T-005 QA-019 fix — independent reviewer (relayed by the owner) — 2026-12-17 (transcribed by Claude Code)
Commit reviewed: 7594433
Verdict: **PASS, development scope.** Independent simulation: 51 accounts over 51 consecutive minute cycles; incomplete coverage always blocked follow-ups; every account received its turn. T-005 stays `review` and **awaiting live verification** (owner-approved read-only Meta check of the exact period end, dev check of `quota_apply_reconciliation`); reconciliation stays disabled by default; the original QA-012 finding text is still to be attached.

### QA-021 — T-014 draft patch `.next/T014-7594433/T014-review.patch` (migration 080) — independent review by Claude Code (author of the patch: Codex) — 2026-12-17
Scope: static review against migrations 076 (latest `redeem_invitation`) and 078; patch NOT applied to the repository, no database executed, no production, no deployment.
Verdict: **PASS (static review). Not yet approved for application:** the T-014 acceptance criterion "dry run on dev DB" is still outstanding, and nothing below was executed against Postgres.
Checks and evidence:
- Delta against 076's `redeem_invitation` is exactly: one declaration (`v_seed_only`), the settings/rules lock + seed comparison, and nine added table checks. Signature, `SECURITY DEFINER`, `search_path`, auth, expiry, membership and ownership checks, error codes and the final profile/invitation/DELETE sequence are byte-identical. A scan of all migrations (CREATE TABLE and ALTER TABLE ... REFERENCES accounts(id)) finds 40 account-scoped tables; none is missing from the function and none that 076 checked was dropped. The nine 078 tables (`followup_settings`, `followup_rules`, `messaging_quota`, `messaging_usage_snapshots`, `ctwa_windows`, `followup_jobs`, `followup_events`, `followup_tasks`, `contact_followup_optouts`) are all present; the other seven are checked unconditionally, only settings and rules are exempt and only when the whole seed is unchanged.
- Patch applied to a scratch copy only: the previously failing `redeem-invitation-migration.test.ts` passes, and the draft's own test passes (8/8). The new test is textual, so it proves wiring, not behaviour.
- Seed fidelity versus 078 (`followup_ensure_defaults`): all 12 settings columns and all 14 rule columns are compared; names, stages, delays and the three action texts are identical to 078 (verified by script, not only the test); `created_at = updated_at = settings.updated_at` matches how the backfill runs (one transaction, one `now()`); any edit bumps `updated_at` through the existing trigger, so every customization, a deleted or added rule, a product-bound rule, an activated or un-flagged rule, a changed setting or a no-op re-save (conservative) keeps the account protected.
- Untouched seeded account: `v_seed_only` true, settings and rules ignored, all other tables empty, so redemption proceeds and the cascade only removes the seed. Observation, not a defect: no code path seeds new signups (`followup_ensure_defaults` is called only by 078's backfill and dev scripts), so the exemption matters for accounts that existed when 078 ran.
- Concurrency: the account row is locked FOR UPDATE, which blocks any concurrent INSERT of a child row (FK KEY SHARE conflict) and so protects against rows appearing before the DELETE; the new settings/rules row locks close the remaining gap (an UPDATE of an existing seed row between the check and the cascade). READ COMMITTED re-evaluates after the lock wait. The draft's comment is accurate. Residual, low: a session holding a settings/rules row lock that then needs the account row can deadlock with a redeem; PostgreSQL aborts one side and a retry succeeds.
- Permissions: `CREATE OR REPLACE` keeps owner and ACL (same practice as 071, 075, 076), so no GRANT is lost; restating them would be harmless.
Required before the patch is applied anywhere (not a code defect): (1) dev-DB dry run per T-014, covering: untouched seeded account accepts; changed setting blocks; edited, added, deleted and activated rule each block; an account with a job, quota row or opt-out blocks; a concurrent rule edit during redemption; (2) apply only after 078 and 079 (080 references tables from 075, 076 and 078; on a database without them the function compiles but every redemption fails at run time). A one-statement guard at the top (`to_regclass` checks that raise) is recommended hardening, not required. Not verified: SQL syntax by a parser (none available locally; the `WITH ... SELECT EXISTS (...) INTO` form and the VALUES typing were read by hand and follow existing patterns).

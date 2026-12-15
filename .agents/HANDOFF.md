# Handoff

Last updated: 2026-12-15 by Claude Code (QA-002: T-003 changes_required; stopped, usage nearly exhausted).

## Git state at handoff
- Branch `th01/setup-fixes`. Application baseline `b8aea83`. Reviewed coordination commits: `0be992f` (setup) and `81641c9ead4fe8559a48810ffc15f6e8d6b0b90e` (QA-000 correction, independently reviewed in QA-001). A later commit records QA-001; run `git log --oneline -4` for its hash (a file cannot contain its own commit hash).
- Working tree should be clean; if not, someone changed files after this handoff — inspect before editing.

## What exists
Coordination infrastructure plus the T-003 webhook change (no database, deployment or VPS change): `AGENTS.md`, `CLAUDE.md`, `.agents/*`, `.gitignore` entries for `.agents/local/`, `.dev.vars`, `.dev.vars.*`. No application, database, deployment or VPS change was made.

## Current active editor
None. T-003 is `changes_required`; the next claimant (Claude Code or Codex, owner's choice) must claim it before editing.

## Resume instructions
1. Read `AGENTS.md`, `.agents/PROTOCOL.md`, root `PROJECT_STATUS.md` and `NEXT_TASK.md`.
2. Verify Git state against the above.
3. Pick the first `pending` task in `TASK_QUEUE.json` whose dependencies are `done` and whose owner-approval flag is satisfied.

## Exact next action
1. Fix T-003 per QA-002 (`changes_required`, commit e1c6563): Late-pricing / quota-accounting issue (as relayed by the owner; the reviewer's full text is not stored in the repo): pricing that arrives after the status was already applied, or on a status that cannot advance the row, is dropped (the limitation the implementer documented). The 078 trigger counts a free-tier delivery only when the row is delivered/read with pricing_subtype = free_tier and quota_counted_at is null, so a delivery whose pricing arrives late is never counted and free-tier quota is under-counted. Fix not started; the exact fix design is for the next implementer, checked against the reviewer's findings.
   Start from `src/lib/whatsapp/message-status-sync.ts` and the status trigger in `supabase/migrations/078_smart_followups.sql` (around the free-tier counting block). Any change to migration 078 or a new migration is dev-only and needs owner approval first. Re-run typecheck, lint, unit tests, then return to `review`.
2. T-004 stays unapproved and not started. T-014, T-002, Q-004 unchanged.

## T-003 summary (details: root `PROJECT_STATUS.md` → "T-003 result")
Pricing (type, category, subtype, pricing_model) from Meta status webhooks is parsed, stored with the status update and parked with early statuses. Files: message-status-sync.ts(+test), webhook/route.ts, route.test.ts, account-scope.test.ts (mock only).
Checks: typecheck pass; unit tests 2158 pass / 1 fail; lint 0 errors in changed files.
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

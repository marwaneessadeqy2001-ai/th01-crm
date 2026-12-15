# Handoff

Last updated: 2026-12-15 by Claude Code (T-003 implemented, in review).

## Git state at handoff
- Branch `th01/setup-fixes`. Application baseline `b8aea83`. Reviewed coordination commits: `0be992f` (setup) and `81641c9ead4fe8559a48810ffc15f6e8d6b0b90e` (QA-000 correction, independently reviewed in QA-001). A later commit records QA-001; run `git log --oneline -4` for its hash (a file cannot contain its own commit hash).
- Working tree should be clean; if not, someone changed files after this handoff — inspect before editing.

## What exists
Coordination infrastructure plus the T-003 webhook change (no database, deployment or VPS change): `AGENTS.md`, `CLAUDE.md`, `.agents/*`, `.gitignore` entries for `.agents/local/`, `.dev.vars`, `.dev.vars.*`. No application, database, deployment or VPS change was made.

## Current active editor
None. T-003 implementation is committed; Claude Code has released it for independent review. Do not edit T-003 files until QA-002 reports.

## Resume instructions
1. Read `AGENTS.md`, `.agents/PROTOCOL.md`, root `PROJECT_STATUS.md` and `NEXT_TASK.md`.
2. Verify Git state against the above.
3. Pick the first `pending` task in `TASK_QUEUE.json` whose dependencies are `done` and whose owner-approval flag is satisfied.

## Exact next action
1. Independent QA of T-003 (QA-002, read-only workflow in `PROTOCOL.md`): review the T-003 commit (`git log` after `ef4b51d`).
2. If pass: owner may approve T-004 (runner). T-004 is **not** approved or started.
3. Still open: T-002 (Codex access), Q-004 (ChatGPT Work stays read-only), T-014 (found defect, needs owner approval).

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

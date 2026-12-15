# Handoff

Last updated: 2026-12-15 by Claude Code (end-of-session checkpoint: TS fix committed, SQL 079 open).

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
State: T-003 TypeScript is committed and passed static review (QA-003); tests relayed by ChatGPT Work: typecheck, changed-file lint, 107/107 focused, full suite 2167 pass + 1 pre-existing failure (T-014). **T-003 is incomplete: SQL 079 is open.**
Next session, in order:
1. Correct migration 079 per the SQL findings in `QA_REPORT.md` (QA-003). Main fix: never raise from the trigger; skip and warn like 078. Keep 078 unchanged.
2. Prepare regression tests/dry-run cases (NULL delivered_at, no config, account mismatch, concurrent duplicates on separate connections, month boundary).
3. **Ask the owner for approval before any database execution** (dev only; never production).
4. Independent review of the corrected 079, then T-003 back to `review`.
Reference drafts (local only, untracked, ignored via .git/info/exclude): `T003-079-draft.patch`, `T003-e8481f9.patch`, `T003-status-only.patch` in the repo root; recreate from QA_REPORT if lost. Not for commit.
T-004 is not approved or started. T-002, T-014 open. Q-004: no formal owner decision is recorded in the repo; do not assume ChatGPT Work write access.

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

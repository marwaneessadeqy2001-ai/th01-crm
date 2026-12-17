# Handoff

Last updated: 2026-12-17 by Claude Code (079 applied to dev, concurrency run passed; awaiting independent QA).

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
State: T-003 is in `review`. TypeScript already passed (QA-003); do not redo it. `079_late_pricing.sql` is **applied to dev only** (dev at 079); not in production. 078 is unchanged.
1. Independent QA of the dev evidence (record as QA-006): dry run 29/29 rolled back; `push-dev --dry-run` listed only 079; applied; triggers, SECURITY DEFINER, `lock_timeout=2s`, `quota_error` and revoked anon/authenticated execute verified; concurrency 6/6 (10 duplicate writers once; pricing vs status race once in the delivery month; 10 parallel messages no lost increment; locked counter: status advanced after 2.1 s, `error:55P03` recorded, not counted; cleanup complete, counters as before).
2. Only with a passing verdict: T-003 `done`. Production apply (078 + 079 together) is a separate owner approval.

Review focus: trigger name order and the `-infinity` mask (078 must never count); `delivery_time_unknown` is permanent; `lock_timeout` covers only locks inside the function, and `statement_timeout` cancellation is not catchable; `auth.users` fixture insert in the dry run is unverified.

Checks this session: `node --check` on both scripts; SQL and both PL/pgSQL bodies parsed (libpg-query, pg-query-emscripten, in scratchpad); typecheck pass; lint: only the known `custom-worker.ts` error; tests 2166 pass / 2 fail (`redeem-invitation-migration` = T-014; `ai/usage` truncation test failed once in the full run, passed 4/4 alone).
QA-004 fix checks: `node --check` on both scripts; month-boundary dates checked with Intl (Asia/Tokyo); concurrency failure paths (partial connect, failed write, leftover counter row) run against a fake driver in the scratchpad. No database.
Reference patches (`T003-*.patch`, untracked, ignored) are superseded. T-004 and T-014 not started.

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

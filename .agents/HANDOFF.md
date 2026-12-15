# Handoff

Last updated: 2026-12-15 by Claude Code (record QA-001; T-000 and T-001 done).

## Git state at handoff
- Branch `th01/setup-fixes`. Application baseline `b8aea83`. Reviewed coordination commits: `0be992f` (setup) and `81641c9ead4fe8559a48810ffc15f6e8d6b0b90e` (QA-000 correction, independently reviewed in QA-001). A later commit records QA-001; run `git log --oneline -4` for its hash (a file cannot contain its own commit hash).
- Working tree should be clean; if not, someone changed files after this handoff — inspect before editing.

## What exists
Coordination infrastructure only: `AGENTS.md`, `CLAUDE.md`, `.agents/*`, `.gitignore` entries for `.agents/local/`, `.dev.vars`, `.dev.vars.*`. No application, database, deployment or VPS change was made.

## Current active editor
None. Next claimant must set it in this file and in `TASK_QUEUE.json`.

## Resume instructions
1. Read `AGENTS.md`, `.agents/PROTOCOL.md`, root `PROJECT_STATUS.md` and `NEXT_TASK.md`.
2. Verify Git state against the above.
3. Pick the first `pending` task in `TASK_QUEUE.json` whose dependencies are `done` and whose owner-approval flag is satisfied.

## Exact next action
T-000 and T-001 are `done` (QA-001, see `QA_REPORT.md`). Open items, all owner-driven:
1. T-002: Codex access still unverified; stays `pending` until independently verified.
2. Q-004: ChatGPT Work stays a read-only reviewer; write/push unverified; decision pending.
3. Q-001: T-003 stays `pending` until the owner approves starting it.
No application task has been started.

## Next application task (not started)
T-003 — status webhook passes Meta pricing fields (`message-status-sync.ts`, `webhook/route.ts`, unit tests), then T-004 runner. Details: root `NEXT_TASK.md` → Phase 5.3.

## Checks run for T-000
Recorded in the final commit report: JSON validity, task-dependency consistency, markdown link targets, diff scope, secret scan. Application tests were not run (no app code changed).

## Known traps
- Supabase CLI in this repo is linked to production: never a plain `db push`.
- Handset tests redirect the test number's webhook; need owner approval and a cleanup afterwards (`docs/dev-webhook-tunnel.md`).
- Repo is public.

## Blockers
None for coordination. ChatGPT Work: read-only access verified (QA-001), write/push unverified, application tests not run by it. Codex access unverified (T-002).

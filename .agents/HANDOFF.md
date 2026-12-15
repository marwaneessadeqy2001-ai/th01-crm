# Handoff

Last updated: 2026-12-15 by Claude Code (task T-000, coordination setup).

## Git state at handoff
- Branch `th01/setup-fixes`. Application baseline `b8aea83`. The coordination commit is the one after it: run `git log --oneline -3` for its hash (a file cannot contain its own commit hash).
- Working tree should be clean; if not, someone changed files after this handoff — inspect before editing.

## What exists
Coordination infrastructure only: `AGENTS.md`, `CLAUDE.md`, `.agents/*`, one `.gitignore` line (`.agents/local/`). No application, database, deployment or VPS change was made.

## Current active editor
None. Next claimant must set it in this file and in `TASK_QUEUE.json`.

## Resume instructions
1. Read `AGENTS.md`, `.agents/PROTOCOL.md`, root `PROJECT_STATUS.md` and `NEXT_TASK.md`.
2. Verify Git state against the above.
3. Pick the first `pending` task in `TASK_QUEUE.json` whose dependencies are `done` and whose owner-approval flag is satisfied.

## Exact next action
Owner (Marwane): review the coordination commit, then decide Q-001 (start T-003, the status-webhook task). Optionally run T-001 / T-002 to verify ChatGPT Work and Codex access. No application task has been started.

## Next application task (not started)
T-003 — status webhook passes Meta pricing fields (`message-status-sync.ts`, `webhook/route.ts`, unit tests), then T-004 runner. Details: root `NEXT_TASK.md` → Phase 5.3.

## Checks run for T-000
Recorded in the final commit report: JSON validity, task-dependency consistency, markdown link targets, diff scope, secret scan. Application tests were not run (no app code changed).

## Known traps
- Supabase CLI in this repo is linked to production: never a plain `db push`.
- Handset tests redirect the test number's webhook; need owner approval and a cleanup afterwards (`docs/dev-webhook-tunnel.md`).
- Repo is public.

## Blockers
None for coordination. ChatGPT Work / Codex access unverified.

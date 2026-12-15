# TH01 Multi-Agent Protocol (pilot v1, 2026-12-15)

Uses only existing subscriptions, local files and Git. No servers, APIs, MCP servers or extra dependencies.

## Roles
| Agent | Role | May edit files |
|---|---|---|
| Marwane | Product Owner, final decisions, approvals, production access | yes |
| Claude Code | Development, implementation, tests | yes, when it holds the claim |
| Codex | Development, code review, task continuation | yes, when it holds the claim |
| ChatGPT Work | Planning, strategy, independent QA | read-only unless the owner says otherwise; writes QA findings only to `QA_REPORT.md` / proposals to `DECISIONS.md` |

Access of ChatGPT Work and Codex to this repository is **unverified** until tasks T-001 / T-002 pass from their own environments.

## Source-of-truth map (no duplicates)
- Project state: `PROJECT_STATUS.md` (root, canonical). Next steps: `NEXT_TASK.md` (root, canonical).
- `.agents/*` holds coordination only and **links** to those two files instead of copying their content.
- If `.agents/` and the root files disagree, the root files win for project facts; fix `.agents/` and note it in HANDOFF.

## Task lifecycle
`pending -> in_progress -> review -> done`; also `blocked`, `changes_required`, `cancelled`.
- `pending -> in_progress`: agent verifies Git state, checks dependencies are `done`, sets `assigned_agent`, writes the claim in HANDOFF. A JSON assignment is **not a lock**; the pilot relies on sequential editing.
- `in_progress -> review`: required tests run and recorded; HANDOFF updated; commit made.
- `review -> done`: an agent other than the implementer (or the owner) records an independent QA verdict in `QA_REPORT.md`. Only then `done`.
- `review -> changes_required -> in_progress` on findings. `blocked` needs the blocker and exact next action written.
- Never mark a task `done` on unverified work. Never invent progress, test output or access capabilities.

## Workflow for every agent
1. Read `AGENTS.md` entry list. 2. Verify branch, commit, working tree. 3. Claim one task. 4. Stay in `allowed_scope`; stop and ask on scope creep. 5. Implement small, reviewable commits. 6. Run required tests; record pass / fail / not tested exactly. 7. Update queue, status and HANDOFF at each checkpoint. 8. Hand off with the exact next action.

## Git rules
- Branch `th01/setup-fixes` for the pilot; one editing agent at a time; commit before handing off so the tree is clean.
- Future parallel work: one branch or `git worktree` per task (`th01/<task-id>-<slug>`), disjoint file scopes, merge by the owner.
- Never force-push, rewrite published history, skip hooks, or amend another agent's commit. Commit messages: conventional style, task id in the body.
- Do not modify global Git config; repo identity is already set.
- Stage files by name, never `git add -A` blindly; check `git status` for secrets and unrelated files first.

## Security and permissions
Repository is public. Never commit: API keys, tokens, env files, credentials, customer data, phone numbers, banking details, private business information, private AI specifications. Keep them in gitignored local files (`.env.local`, `.env.production.backup`, `.env.dev.secrets`, `TH01_CRM_AI_AGENT_SPEC.md`, `.agents/local/`) and reference by filename only.
Forbidden without explicit owner approval in the current session: deploy; production DB changes (including migrations 073–078); disabling the production kill switch; touching Garean or the commercial WhatsApp number; VPS configuration; real customer messages; purchases or paid API/template usage; handset tests (they redirect the test webhook).
Development database only: migration work follows `scripts/followups-dev/README.md`.

## Quality gates
`npm run typecheck`, `npm run lint`, `npm test`, plus task-specific dev checks. Report what was **not** run. Significant tasks need independent QA before `done`.

## Future: TH01 Agent Bridge (concept only — NOT implemented, nothing installed)
Possible later automation, each step needing owner approval and verified vendor support:
- Shared task queue consumed by agents (this `TASK_QUEUE.json` evolves into it).
- Automatic handoff generation from Git state and queue.
- Agent selection by availability.
- Continuation when an agent reaches its usage limit — handoff only through official means; **no bypassing limits or account restrictions**.
- Official CLI or API adapters only where the vendor and subscription actually provide them (not assumed).
- Reliable locking (lock files or Git branches/worktrees), not JSON assignments.
- Execution logs and mandatory independent QA.
- Human approval gate for sensitive operations (deploy, production DB, messaging, spending).

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.

# TH01 CRM — shared agent entry point (mandatory for every agent)

Agents: ChatGPT Work (planning, strategy, independent QA), Claude Code (development, testing), Codex (development, code review), Marwane (Product Owner, final authority).
You may be resuming after another agent. **Do not rely on any previous conversation.** The files below are the memory.

## Read in this order before any task
1. `.agents/PROTOCOL.md` — rules, task lifecycle, Git, security.
2. `PROJECT_STATUS.md` — **canonical verified project state** (repo root; never duplicated).
3. `NEXT_TASK.md` — **canonical ordered next steps** (repo root).
4. `.agents/HANDOFF.md` — where the last agent stopped and the exact next action.
5. `.agents/TASK_QUEUE.json` — structured tasks, dependencies, acceptance criteria, scope.
6. `.agents/DECISIONS.md` and `.agents/QA_REPORT.md` — only when relevant.

## Before touching a file
- Run `git branch --show-current`, `git log --oneline -3`, `git status --short`. Compare with `.agents/HANDOFF.md`. If they disagree, stop and report; do not guess.
- Claim exactly one task (set `in_progress`, set `assigned_agent`, commit or record it in HANDOFF) and stay inside its `allowed_scope`.
- Pilot rule: **one editing agent at a time.** Other agents are read-only reviewers.
- Never overwrite uncommitted changes you did not make.

## Hard limits (owner approval required, no exceptions)
No deploy; no production database changes; never disable the production kill switch; no changes to Garean or the commercial WhatsApp number; no VPS configuration changes; no real customer messages; no purchases or paid API usage.
**This repository is public.** Never commit secrets, `.env*`, tokens, customer data, phone numbers, banking details, or private specs (`TH01_CRM_AI_AGENT_SPEC.md`, `.agents/local/` are gitignored).

## Finishing
Run the task's required tests, record what passed, failed or was not tested, then update `TASK_QUEUE.json`, `PROJECT_STATUS.md` (if state changed) and `.agents/HANDOFF.md`. Significant work goes to `review`, never straight to `done`.

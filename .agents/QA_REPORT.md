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

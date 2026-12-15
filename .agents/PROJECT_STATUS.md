# Agent status pointer

**The canonical verified project state is `../PROJECT_STATUS.md`; the canonical next steps are `../NEXT_TASK.md`.** This file is a short index only. Do not copy state here; if it conflicts, the root files win.

## Snapshot (verified from the repository on 2026-12-15)
| Item | Value | Evidence |
|---|---|---|
| Branch | `th01/setup-fixes`, in sync with `origin/th01/setup-fixes` | `git status -sb` |
| Last application commit | `b8aea83` (migration 078, follow-ups DB layer) | `git log` |
| Dev database | migration 078 | root PROJECT_STATUS.md |
| Production database | migration 072 (073–078 not deployed) | root PROJECT_STATUS.md |
| Deployed VPS release | `fc986d0` | root NEXT_TASK.md |
| Production kill switch | ON | root NEXT_TASK.md |
| Garean / commercial number / VPS | untouched | root PROJECT_STATUS.md |
| Phase 5.3 | DB layer only; 84/84 dry-run checks and quota concurrency test passed on dev; no runner, webhook change or UI; follow-ups off by default | root PROJECT_STATUS.md, `scripts/followups-dev/README.md` |

Not re-verified by the coordination setup: the live database states, the VPS and the kill switch (no access used, by design). They are taken from the root documents.

## Limitations and blockers
- ChatGPT Work and Codex repository access: **unverified** (T-001, T-002).
- Pricing columns are empty until the status webhook passes Meta pricing fields; shared-number follow-ups stay blocked as "quota uncertain" until reconciliation exists.
- Private AI spec is gitignored and local to the owner's PC; other agents cannot see it unless the owner provides it.

## Discrepancies found at audit (2026-12-15)
- Root `PROJECT_STATUS.md` header still says "Last updated 2026-12-14" while its Phase 5.3 section is dated 2026-12-15. Content is consistent with `NEXT_TASK.md`; header left unchanged (canonical file, not edited by this task).
- Repo `AGENTS.md` previously held only the Next.js warning, and `CLAUDE.md` only `@AGENTS.md`; both extended, originals preserved.

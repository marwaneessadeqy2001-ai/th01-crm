# Decisions

Approved items cite their source; the detailed history lives in `PROJECT_STATUS.md`.

## Approved
| ID | Decision | Source / rationale |
|---|---|---|
| D-001 | Orders are deals with a product (architecture B); no separate order table. | PROJECT_STATUS.md, Phase 5.2 |
| D-002 | Follow-ups are free-form text only; no paid templates; no automatic send after last customer message + 23 h; max 2 per order; never resend an uncertain outcome. | NEXT_TASK.md, Phase 5.3 rules |
| D-003 | Follow-ups disabled by default; production kill switch stays ON. | PROJECT_STATUS.md |
| D-004 | Production deploys and DB changes only with explicit owner approval; apply 073–078 before the code, kill switch ON. | NEXT_TASK.md |
| D-005 | Do not modify Garean or the commercial WhatsApp number; test only on the Meta test number. | PROJECT_STATUS.md ground rules |
| D-006 | Multi-agent pilot: one editing agent at a time; independent QA before `done`; repo stays public so private context stays in gitignored files. | Owner request 2026-12-15 |
| D-007 | `PROJECT_STATUS.md` and `NEXT_TASK.md` stay the canonical state; `.agents/` only coordinates. | Owner request 2026-12-15 |

| D-008 | Task chain follows NEXT_TASK.md order (T-003 to T-008 strictly sequential in the pilot); T-001/T-002 are dependency-free bootstrap tasks; T-013 and T-009 to T-012 are documented exceptions. | QA-000 finding 5 |
| D-009 | Owner approved T-003 only (2026-12-15). T-004 and later need separate approval. Stop at `review`. | Owner message 2026-12-15 |

## Awaiting owner approval
| ID | Question |
|---|---|
| Q-001 | ~~Start T-003?~~ **Answered 2026-12-15: approved by the owner for T-003 only** (see D-009). |
| Q-002 | Production release of migrations 073–078 and the imported flows (separate approvals; activation is another). |
| Q-003 | Phase 5.4–5.6 scope and the private AI spec: provide it to which agents, and how (local file, not Git). |
| Q-004 | **Pending owner decision.** Whether ChatGPT Work may write to the repository or stays a read-only reviewer. Until decided: read-only; use the reviewer workflow in `PROTOCOL.md`. |

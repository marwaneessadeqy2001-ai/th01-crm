@AGENTS.md

# Claude Code specifics
- Follow `AGENTS.md` and `.agents/PROTOCOL.md` first; they apply to Claude Code like any other agent.
- The user's global instructions (RTK, Graphify, hooks, subagents such as `haiku-helper` / `opus-expert`, model policy) stay in force and are not duplicated here. The video-production rules apply only to video tasks, not to this CRM.
- `graphify-out/` is local and gitignored; use it for architecture questions if present, never commit it.
- Private context lives in gitignored files (`.env.local`, `.env.dev.secrets`, `TH01_CRM_AI_AGENT_SPEC.md`, `.agents/local/`). Refer to them by name; never copy their contents into tracked files.
- Dev database commands: the Supabase CLI here is linked to **production**. Use `--db-url <dev>` or the scripts in `scripts/followups-dev/`; never a plain `db push`.
- Commit only when asked or when the claimed task says so; end commits with the attribution line required by the session.

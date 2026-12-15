# Phase 5.3 follow-ups: dev-only checks

Reproducible checks for migration `078_smart_followups.sql`. **Development database only.**
No credentials are stored here: `db.mjs` reads the dev connection from the gitignored
`.env.dev.secrets` and `.env.local`, and refuses to run if the dev project is the production
project (`.env.production.backup`).

```
npm install --no-save pg                      # not a project dependency
node scripts/followups-dev/dry-run-078.mjs    # applies 078 inside ONE transaction, 84 checks, ROLLBACK
node scripts/followups-dev/concurrency-078.mjs   # needs 078 applied; 12 parallel connections reserve quota
node scripts/followups-dev/push-dev.mjs --dry-run   # list pending migrations on dev (drop the flag + add --yes to apply)
```

The dry run uses fixtures inside the transaction (a product, contacts, conversations, orders,
messages) and leaves nothing behind; its last check compares the database state before and after.
`push-dev.mjs` wraps `supabase db push --db-url` with the dev URL so the CLI, which is linked to
production in this repo, can never target production by accident.

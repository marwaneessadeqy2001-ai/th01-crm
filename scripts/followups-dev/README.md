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

## Migration 079 (late free-tier pricing)

Run on dev 2026-12-17 (dry run 29/29, concurrency 6/6); 079 is applied to dev. Each step needs owner approval. Use dev only, while nothing else is using it.

```
node scripts/followups-dev/dry-run-079.mjs      # applies 079 inside ONE transaction, then ROLLBACK
node scripts/followups-dev/push-dev.mjs --dry-run   # must list 079 only; then --yes to apply
node scripts/followups-dev/concurrency-079.mjs  # needs 079 applied; commits fixtures, then deletes them
```

The dry run covers late, duplicate and legacy rows, the month boundary, missing config, blank
phone, account mismatch, an unexpected error with manual retry, and kept 078 side effects.
Concurrency covers duplicate writers, pricing racing a status change, parallel messages and a
locked counter row.

## Follow-up runner E2E (T-004)

DEV only, fake Meta, no real message possible (`fetch` is replaced: only the dev database and the fixture's fake Graph endpoint are reachable). It creates one disposable account and deletes it, and fails if anything is left or another account changed. It refuses to start if dev already has live follow-up jobs, or if the Supabase URL is the production one.

```
npx vitest run --config vitest.followups-e2e.config.ts   # 37 tests, about 1.5 minutes; not part of npm test
```

## T-005 reconciliation

Unit tests also cover the account listing (`reconcile-deps.test.ts`: complete pagination, unresolved accounts). Coverage is exact: a data point must end exactly at the requested end; no reporting lag is assumed (confirm the real bucket ends in the owner-approved live check).

Unit tests only (`npx vitest run src/lib/followups/reconcile.test.ts`): mocked Graph responses, no network, no database. A dev check of `quota_apply_reconciliation` and the live read-only Meta check are separate, owner-approved steps (see PROJECT_STATUS.md, T-005).

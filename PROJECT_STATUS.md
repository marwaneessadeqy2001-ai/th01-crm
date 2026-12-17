# TH01 CRM — Project Status

_Last updated: 2026-12-14 (development milestone: imported sales flows). Stable checkpoint: tag `v0.1-stable` (commit `f771d79`) on branch `th01/setup-fixes`; **deployed release `fc986d0`**. Production database at migration 072; development at 078._

TH01 CRM is an internal WhatsApp CRM for TH01 Taalim, a fork of [WACRM](https://github.com/ArnasDon/wacrm) (MIT licence, kept).
Goal: replace Garean (300 MAD/month) with 0 MAD setup and ≤ 50 MAD/month hosting.

> **This repository is public.** Never commit `.env*`, `.dev.vars`, tokens, keys, project refs or phone numbers.
> Secrets live only in gitignored local files (`.env.local` = DEV since session 4, `.env.production.backup` = PROD, `.env.dev.secrets`), in `/etc/th01-crm/env` on the VPS, and in the CRM database (encrypted).

## Ground rules (still in force)
- Do not modify Garean or the production WhatsApp number. Use only the Meta **test** number.
- No purchases or paid tiers without explicit owner approval.
- No AI features enabled yet. No full UI redesign yet.
- Do not modify global Git config. Repo-local identity: `TH01 Taalim` + GitHub noreply email.

---

## Phase 5.3: smart follow-ups (database layer done on DEV; checkpoint 2026-12-15)

**State:** migrations `078_smart_followups.sql` and `079_late_pricing.sql` are applied to **dev only** (dev at 079, production still at 072, nothing deployed). The webhook pricing change (T-003, done) and the follow-up runner (T-004, in review) are written; the UI is **not written**. Follow-ups are off for every account and the three example rules are inactive.

### T-006 order-stage step and opt-out webhook (2026-12-17, done for development scope: QA-013 supplement accepted by the owner; not deployed, no migration)
- **Step "Set order stage"** (`set_order_stage`): `src/lib/automations/order-stage.ts` calls migration 076's `order_write` as actor `flow` (service role) with the account, contact, product, optional conversation and the idempotency key `automation:<log>:<step>`. **Bots cannot exceed proof_received**: the stage is checked before any database call (`AUTOMATION_ORDER_STAGES`), validation refuses it at activation, the builder offers only those five stages, and `order_write` refuses it again. A bot also cannot move an order backwards (SQL). Wired into engine, types, validation, builder (stage + product pickers) and en/es/pt/ko messages.
- **Opt-out webhook:** a `user_preferences` change (`category: marketing_messages`, `value: stop`) from a signed delivery calls `followup_opt_out_set` (source `meta_user_preferences`, role system), which also cancels the contact's scheduled follow-ups. Account = signed `phone_number_id`; the contact is found only inside that account by phone (`wa_id`) or business-scoped id. **A `resume` is ignored: only a person can clear an opt-out.** Unknown customers are not created. Failures are counted, logged without identities, never thrown.
- **Tests (mocked):** order-stage 8, validation 1, user-preferences 8, webhook route 3; typecheck/lint/suite below. **Not run:** anything against a database or Meta. Payload shape comes from Meta's `user_preferences` webhook reference (fields wa_id, user_id, category, value); confirm against a real delivery during handset testing (T-008).
- Release gate: T-005 stays mandatory before production release and final acceptance (T-008 depends on it).

### T-005 pricing analytics reconciliation (2026-12-17, DEFERRED by owner after QA-012 changes_required; reconciliation disabled; not deployed, never run against live Meta)
Code: `src/lib/followups/reconcile.ts` (pure checks + orchestration), `reconcile-deps.ts` (read-only Graph + DB wiring), a cron pass in `api/automations/cron/route.ts` that is **off unless `FOLLOWUP_RECONCILE_ENABLED=true`**. No migration: it calls 078's `quota_apply_reconciliation` unchanged.
- **Meta semantics (official pages read 2026-12-17):** free tier = 1,000 delivered service messages per phone number per month, reset 12am Messaging-account timezone, effective 2026-10-01; webhook pricing is `free_customer_service`/`service`/`free_tier` inside the tier and `regular` after. `pricing_analytics` (on the WABA; `start`/`end` UNIX; granularity DAILY/HALF_HOUR/MONTHLY; pricing_type FREE_CUSTOMER_SERVICE/FREE_ENTRY_POINT/REGULAR; dimensions incl. PHONE; 1-year lookback) has **no subtype**, so its FREE_CUSTOMER_SERVICE+SERVICE volume is an upper bound of free-tier usage (it also includes policy-exempt messages): safe, only more conservative.
- **Rules enforced:** one request per phone (MONTHLY, VOLUME, dimensions PHONE/PRICING_CATEGORY/PRICING_TYPE); the month is computed in `followup_settings.timezone` (what `followup__period` uses) and every data point must start exactly at that zone's local month start, otherwise the zone differs from Meta's and nothing is written; only months from 2026-10 (earlier free service volume was unlimited); free-entry-point rows are dropped before the RPC; `apply` is called only for a fully verified response.
- **Fail closed (nothing written, `reconciled_at` not refreshed, follow-ups stay `quota_uncertain` once it ages past 36 h):** empty/missing/malformed response, unknown pricing type, bad volume, duplicate rows (also across pages), another or missing phone number, misaligned period, **no explicit FREE_CUSTOMER_SERVICE/SERVICE row** (the SQL would read an absent row as zero usage), Meta volume below our own confirmed free count (stale or incomplete), paging to a non-`https://graph.facebook.com` host, a paging loop or more than 10 pages, unreadable display number, unknown timezone, any Graph/RPC error. Errors are reduced to a reason code (no tokens or bodies logged). One account failing never affects another; each call uses that account's own token, WABA and phone.
- **QA-011 additions:** all rows share one period (QA-012 supplemental superseded the lag allowance: coverage is now EXACT, every point must end exactly at the requested end, no lag assumed; a future end is rejected); a free-service volume below the previous `meta_reported_free` is rejected; a quota read error is a failure, never zero; **every failure clears `reconciled_at` of that phone and month** (one scoped service-role UPDATE, no migration) so 078 blocks as quota_uncertain immediately, and the cron (`cron-pass.ts`) runs reconciliation before follow-ups and skips follow-ups while evidence could not be cleared or the pass could not run.
- **Tests:** 61 unit tests (`reconcile.test.ts`); typecheck and lint clean. **Not run:** dev DB check of the RPC (needs owner approval: a database write, even rolled back), any live Meta call.
- **Needs live verification (owner approval, read-only):** (1) required token permission (docs read did not state it; `whatsapp_business_management` is expected); (2) `phone_numbers(...)` filter takes the display number digits, and `phone_number` appears in the response with PHONE dimension (if not, every response is rejected as `phone_mismatch`: safe but useless); (3) field-expansion syntax of the dimensions/filters; (4) data-point `start`/`end` for MONTHLY equal the account-timezone month start (else `period_misaligned`); (5) a real month with zero free usage returns an explicit zero row (otherwise that number stays uncertain; accepting absence needs an owner decision, possibly migration 080); (6) paging shape; (7) data delay vs `stale_or_incomplete`; (8) Graph version in `META_API_VERSION` supports the field.

### T-004 follow-up runner (2026-12-17, DONE for development scope after QA-010 PASS on 2a489cc; not deployed, no real Meta/handset test)
- **Code:** `src/lib/followups/` (`core.ts` pure rules, `runner.ts` the pass, `deps.ts` production wiring). One extra pass at the start of `/api/automations/cron`, in its own try/catch so the existing drain is never affected; inert until an account enables follow-ups.
- **Pass:** `followup_settle` -> `followup_claim_due` (batches of 5, 45 s budget) -> per job: render text (no raw `{{...}}` is ever sent) and resolve recipient/token **before** `followup_begin_send` -> send through the existing guard (origin `automation`, 25 s timeout) -> `followup_record_result`. The database owns every rule (23 h window, 2 per order, quota, takeover, reply, opt-out, payment stage).
- **Never resends:** after `begin_send`, only a guard refusal (blocked) or a Meta 4xx other than 408 (rejected) counts as "not sent"; 5xx, 408, network errors, timeouts and a missing message id are `unknown_outcome` with a verify task. A failure before `begin_send` leaves the claim; `settle` requeues it after 10 min.
- **After Meta accepts (QA-007 fix):** (1) `followup_record_result` links the job to the wamid, (2) the `messages` row is inserted (idempotent), (3) statuses that arrived early are replayed (`applyPendingMessageStatuses`, as the manual send path does). A delivered/read/failed webhook therefore either parks and is replayed, or updates the row and 078/079 find the linked job: the job reaches delivered/read/failed, the reservation is released and the delivery is counted once. A storage or replay failure is retried and reported, never resent (QA-008: the replay uses `replayPendingMessageStatuses`, which reports returned database errors instead of looking like "nothing parked", and keeps the parked statuses and pricing whenever any replay write failed; `applyPendingMessageStatuses` is a wrapper with unchanged behaviour); if recording itself fails, the row is still stored and `settle` closes the job as unknown.
- **Kill switch ON:** the pass settles but claims nothing; jobs wait and the 23 h window decides their fate (no mass of blocked rows). Guard blocks (shadow, allowlist, pause) are recorded as `blocked` with the reason.
- **After a confirmed send only:** `add_tag`/`remove_tag` (tag must belong to the account) and `create_task`. `set_order_stage` is **not executed** (counted and logged); stage changes stay with orders and staff.
- **Tests:** 36 follow-up unit tests (`src/lib/followups/*.test.ts`) plus 8 replay tests in `message-status-sync.test.ts`; typecheck pass; suite 2199 pass + known failures (T-014; `ai/usage` truncation test fails only under full-suite load, passes alone); lint clean on changed files. **Fake-Meta E2E on dev: 37/37** (`scripts/followups-dev/README.md`): disposable account, `fetch` restricted to the dev database and the fake Meta, cleanup verified (no rows left, other accounts untouched). Covers scheduling, takeover, reply, payment confirmation (proof/paid/cancelled/receipt), opt-out, disabled, 23 h and the cap, quota exhausted/uncertain/free entry point, render failure, kill switch, shadow, allowlist, two concurrent runners (each job once), hang/network/500 (unknown, never resent), definite refusal, 131050 opt-out, stale-claim recovery, 078/079 delivery + quota tracking, and **early delivery webhooks** (before the row, after linking, before the replay, duplicates, delivered then read, failed, storage failure, duplicate persist).
- **Not tested:** real Meta (error mapping beyond the codes above, 131049), handset, production, a cron run on the VPS.
- **Limits:** a hung request is abandoned, not cancelled (the message may still go out; recorded unknown); no UI; the runner claims for every account in one pass.

### Completed
- **Tables:** `followup_settings`, `followup_rules`, `followup_jobs`, `followup_events` (append-only history), `followup_tasks` (manual follow-up), `contact_followup_optouts`, `messaging_quota` (per phone number and month), `messaging_usage_snapshots` (Meta `pricing_analytics` reconciliation), `ctwa_windows` (Click-to-WhatsApp free entry point), `agent_action_registry`. New nullable columns on `messages` (`delivered_at/read_at/failed_at`, `pricing_type/category/subtype/model`, `quota_counted_at`) and `pending_message_statuses` (pricing). View `message_delivery_outcomes`.
- **Policy enforced by the database:** window cutoff cannot exceed 23 h; max 2 follow-ups per order by default; delays 1 min to 23 h; free-form text only (a template action cannot be stored, `spend_policy` can only be `free_only`); at most one message per follow-up; example rules cannot be activated until edited.
- **Arming:** trigger on `order_events`, so it runs inside the `order_write()` transaction under the same lock. Idempotent per (order, rule, arming event); one live job per (order, rule).
- **Cancel / re-evaluate:** customer reply, stage change, candidate receipt, proof/paid/cancelled/delivered, human takeover (any code path, via `bot_paused_until`), opt-out, rule or follow-ups switched off. Optional re-arm after a reply per rule.
- **Send protocol (functions for the future runner):** `followup_claim_due` (re-checks every condition, reserves quota), `followup_begin_send` (last check, marks the attempt), `followup_record_result` (accepted / blocked / rejected / unknown), `followup_settle` (housekeeping). An attempted send whose outcome is unknown becomes `unknown_outcome` and is **never resent**; staff resolve it.
- **Cost:** classes free / free_entry_point / uncertain / billable / impossible. Free tier counted per phone number (all origins, flows included) from delivered `free_tier` statuses; reserved atomically; blocked when Meta's reported usage is unknown or old (default) or when the margin would be crossed. Only a Meta-confirmed free-entry-point window skips the quota.
- **Opt-out:** exact keyword (configurable; a sentence containing "stop" does not count), Meta errors 131050 and 130403. Only a person can clear it. 131049 is recorded, not retried, and is not an opt-out.
- **Shared actions:** registry with separate roles `human_agent`, `sales_ai`, `admin_ai`, `system`; implemented: cancel, schedule, create task, opt-out, draft an inactive rule. Activating rules, changing settings, clearing opt-outs and confirming payment are human-only.
- **Existing behaviour unchanged:** no existing function was redefined and no trigger removed (compared by hash); only new triggers on `order_events`, `messages`, `conversations`, `contacts`.

### Verified (dev)
- Dry run: apply inside one transaction + **84 checks**, then ROLLBACK, passed before applying and again after (`scripts/followups-dev/dry-run-078.mjs`). Covers arming, dedupe, claim/begin/record, unknown outcome, delivery and pricing, quota, all cancel triggers, window and cap, reconciliation, free entry point, opt-out, AI permissions, and that signed-in users cannot write jobs/events/quota or call server-only functions (7 of 7 refused).
- Concurrency: 12 separate connections reserving against a limit of 5 granted exactly 5 (`concurrency-078.mjs`, throwaway row removed).
- Inbound insert time with the new trigger: no measurable change (about 65 ms before and after, dominated by network from this PC).
- Not re-run after this checkpoint: the unit suite (no application code changed).

### Limitations
- **No application code yet:** nothing sends follow-ups. Pricing columns stay empty until the status handler passes them. `pricing_analytics` is never fetched, so for a number shared with Garean every follow-up is blocked as "quota uncertain" (default `quota_requires_reconciliation`).
- Meta's `pricing_analytics` does not state whether other providers' messages are included, and Garean sharing the number's free tier is an inference. The free entry point window start and end are not exposed by Meta (only up to 7 days and the `free_entry_point` status).
- Quota month uses the UTC month by default (setting); Meta's rule not confirmed. Free tier assumed 1000 per number per month (editable per row).
- Tested on one connection except the quota concurrency check. Concurrent claim of the same job, and staff functions with a real signed-in session, were not exercised.
- The arming and inbound triggers swallow their own errors so an order or a customer message is never lost; a bug there would only log a warning and skip arming.
- One in-flight race remains: a reply arriving during the HTTP request to Meta.
- Morocco rates were not read; MAD is not a billing currency. Paid templates are out of scope.

### T-003 status (2026-12-17 checkpoint)
TypeScript: pricing failures no longer block status writes; late and partial pricing are filled per null column (static review QA-003). **SQL:** `079_late_pricing.sql` is applied to **dev only** (2026-12-17, owner-approved). Dev dry run 29/29 (rolled back) and concurrency run 6/6 passed; **awaiting independent QA** before T-003 is done. Production: apply 078 and 079 together, never 079 alone. It counts each free-tier delivery once, in the delivery month, keeps 078 unchanged while masking its counting block, never fails the message update, and records skips in `messages.quota_error`. Concurrency run: 10 duplicate writers and a pricing/status race counted once, 10 parallel messages lost no increment, a locked counter row delayed the update 2.1 s and was recorded, cleanup complete. Checks: typecheck pass; suite 2166 pass / 2 fail (T-014, plus `ai/usage` which passes when run alone).

Known limits: `delivered_at` is webhook processing time, not Meta's delivery time; rows delivered before 078 are never counted (reconciliation covers them); a failed count is retried only by a later status change or a manual update (see the 079 header); late pricing is not copied to `followup_jobs`; late `free_entry_point` does not confirm a CTWA window.

### T-003 original result (2026-12-15, application code only, dev checks unit-level)
- `message-status-sync.ts`: `parseMessagePricing` reads Meta's `pricing` (`type`, `category`, `subtype`, `pricing_model`) defensively (strings only, trimmed, max 64 chars, else null). Pricing is written in the same UPDATE as the status (so the 078 trigger sees it when it counts a free-tier delivery) and is parked with early statuses. Only non-null fields are written, so a status without pricing never overwrites stored values and never references the new columns (still works on a database without 078). Parked statuses are read with `select('*')` for the same reason.
- The phone number is **not** passed: `messages` has no such column; the 078 trigger resolves it from the account's WhatsApp config. Deviation from the original wording of this step.
- `webhook/route.ts` parses `status.pricing` and hands it to `applyMessageStatus`; broadcast mirror unchanged.
- Limitation: pricing arriving on a status that cannot advance the row (e.g. `sent` after `delivered`) is not stored.
- Tests: 12 new unit tests (parser, patch, parking, folding, route hand-off). Full suite 2158 passed, 1 failed; typecheck passes. The failure (`redeem-invitation-migration.test.ts`) and one lint error (`custom-worker.ts`) are **not from T-003**: both fail on the baseline; the first is because migration 078 added 9 account-scoped tables the `redeem_invitation` check does not cover (tracked as T-014).

### Next implementation tasks (in order, each reviewed before the next)
1. **Status webhook (implemented 2026-12-15, T-003, in independent review; not deployed):** pass `pricing.type/category/subtype/model` and the phone number in the status update patch and in the parked-status path (`message-status-sync.ts`, `webhook/route.ts`), plus unit tests. This also feeds the free-tier counter for flows.
2. **Runner:** one extra pass in the automations cron: `followup_settle`, `followup_claim_due`, then per job `followup_begin_send` → send through the existing engine and outbound guard (origin `automation`) → `followup_record_result`. Timeout or crash after `begin_send` records `unknown`. Fake-Meta E2E on dev.
3. **`pricing_analytics` reconciliation job** (daily, `whatsapp_business_management`, `FREE_CUSTOMER_SERVICE`/`SERVICE` volume) calling `quota_apply_reconciliation`.
4. **Automation step "Order stage"** that calls `order_write` (bots stay capped at `proof_received`); `user_preferences` webhook (`stop`) calling `followup_opt_out_set`.
5. **UI:** Settings → Follow-ups, rule editor (clears the example flag on save), order dialog "Follow-ups" tab, manual task list, log and delivery view. Screens at 1280/375/320.
6. Handset test on the Meta test number (owner approval, free in-window path only), then production only after owner approval: apply 073 to 078 before the code, deploy with the kill switch ON.

## Phase 5.2: order management (development only, not deployed)

An **order is a deal that has a product** (architecture B, as approved). No new order table; the existing pipeline board and deal tables are reused.

- **Migration 076** (applied to **dev only**): `deals.product_id`, `order_stage`, `payment_method_id`, `paid_at/paid_by`, `delivered_at`, `cancelled_at`; an `Orders` pipeline per workspace (created on first use, stage keys fixed); append-only `order_events` (audit trail and the hook for later follow-ups/AI; nothing reads it yet).
- **Rules in the database**, not the app: one open order per customer and product (unique index); price and currency are copied from the quote when the order is created and never change; every write goes through `order_write()` under an advisory lock, with an idempotency key; staff cannot insert, re-stage, re-price or delete orders through the table API; the history cannot be written or deleted from the app.
- **Who sets what:** flows and the system only move an order *forward* and never past `proof_received`; `paid`, `preparing`, `delivered` and `cancelled` are set by a staff member (agent or above) through `order_set_stage`, with the stage they saw (a stale view is refused). Preparation and delivery need confirmed payment. A mistaken payment can be withdrawn before delivery.
- **Flows:** starting a product flow records "interested" inside `flow_start_run` (no extra round trip). After Meta accepts a step, `order_record_flow_step` records the stage, outside the reply path. A message containing `{{payment.<code>}}` records "payment instructions" and the method automatically; "preview sent" and "purchase intent" are chosen per step in the flow builder ("Order stage after this step"). Both imported drafts are set up (dev): preview document step and the price/payment-choice step.
- **UI:** Orders board (`/orders`, product and status filters, reuses the pipeline board; payment, delivery and cancellation are confirmed in a dialog, never by a drag), order dialog with history, "Orders" section in the inbox sidebar with "New order…".
- **Migration 077** (applied to **dev only**, checks pass: ignored before payment details, text/audio ignored, image/document only flags, never changes the stage): a customer's image or document is only recorded as a *candidate receipt* (flag + event). It never changes the stage, so a random photo cannot become "proof received". Without 077, 076 moves to "proof received" on any image or document after payment details (never to "paid").
- **Tests (dev):** all order checks pass (71 incl. receipts) (access, roles, direct-write refusals, manual payment/delivery, 16 simultaneous creations → one order, simultaneous flow steps, two people changing one order, 8 simultaneous deliveries of one event). Unit/regression: 2148 pass. Replay of all 24 imported-flow paths: payloads byte-identical, same database calls before the first send; +1 call per tracked step, after the send. Timing unchanged within noise (keyword median 552 ms, tap 555 ms on the dev PC).
- **Screens checked** (headless Chrome, 1280/375/320, fictional Arabic and long names): no overflow, no page errors.
- **Handset test passed (2026-12-15, new Meta test number, owner handset only, dev app on a named tunnel, see `docs/dev-webhook-tunnel.md`):** WA-EPS70 created the EPS order (Interested, by the workflow) · preview button → PDF → Preview sent · "yes, buy" → price → Purchase intent · CIH → Payment instructions sent with the method recorded · WEB-MIHANI created a separate MIHANI order (Preview sent) while EPS stayed put · a random photo after EPS payment details flagged only EPS ("file received", stage unchanged; MIHANI, with no payment details yet, was not flagged) · MIHANI Attijari → Payment instructions sent · staff confirmed EPS as Paid (paid time and person recorded; Preparation/Delivered were not offered before) → Preparation → Delivered; MIHANI cancelled (lost) · history complete · inbox sidebar showed the same stages. Test data removed, flows back to draft, webhook override cleared, tunnel and app stopped. Observed: first send of a large PDF to a new number was slow (EPS 21 MB: about 25 s; MIHANI: 6 s), probably the one-time media upload; not confirmed.
- **Not done / limits:** automations do not update orders (only flows); a send that Meta accepts but later fails to deliver still counts as sent; column totals use the workspace default currency; board shows the newest 500 orders; no handset test of the new stages yet; no follow-ups, AI or automatic delivery (Phase 5.3+).
- **Production later (each step approved):** apply 073 to 077 before the code, deploy with the kill switch ON.

## Phase 5.1: product catalog (development only, not deployed)
Approved design: catalog plus orders on `deals`. `TH01_CRM_AI_AGENT_SPEC.md` is the official AI specification (private, gitignored, kept on the owner's PC).

**Built:** migration `075` (`products`, `payment_methods`, `flows.product_id`, `flow_runs.quote`; catalog returned by `flow_context`), one placeholder resolver for flows and automations (`src/lib/commerce/variables.ts`, fails closed), Products page, Settings → Payment methods, product selector in the flow builder. Orders, follow-ups and AI are not built.

**Dev database:** at `075`. Both imported drafts now use the catalog (`scripts/convert-flows-to-catalog.mjs` + `scripts/catalog.th01.json`); they remain drafts. Currency MAD.

**Verified:** 2137 tests, typecheck, build; 24/24 button paths send identical payloads before and after conversion (Meta intercepted) with the same database request count (8 before the send, 15 total); median / P95 to send, known contact: keyword 567/987 → 536/600 ms, tap 574/1747 → 577/705 ms (dev PC, noisy); 25 access checks and the flow save/activation routes on dev.

**Screens checked** in headless Chrome at 1280, 375 and 320 px with fictional Arabic data. Fixed: missing section label, code overlapping the price, dialogs taller than a small phone, product picker off screen, and account digit groups shown reversed in the payment preview. The app has no Arabic interface locale, so only Arabic content was checked, not a mirrored layout.

**Not verified:** no handset test. Existing issues seen and left: the flow trigger menus are cut off at 320 px; the flow editor's header reads "Dashboard"; the inbox bubble was not checked for the same digit reordering.

---

## Development milestone: imported sales flows (2026-12-14, not deployed)

Built and tested on the development database and the Meta test number only. Production is unchanged.

### What is in the code
- Flow engine: keyword switch between products, stale-button rejection, per-node reply wait, exact/contains keyword match, document filename, redelivery guard, 25 MB flow documents.
- Documents from our storage are uploaded to Meta and sent by media id, and pre-uploaded for active flows.
- Faster reply path: database functions replace most sequential queries. Takeover, shadow mode and the 24-hour window are re-read in the same transaction that reserves a send; kill switch and allowlist are still checked first in the app.
- Migrations `073` and `074`: **applied to development only**.
- Two flows (MIHANI, EPS PRIMAIRE) exist in the development database as **drafts**. They are not in the repository and not in production.

### Automated results
- Typecheck, production build and 2111 / 2111 tests pass; lint of the changed files has no errors (one unused-import warning).
- `outbound_gate` agrees with the application's guard rules in 192 / 192 combinations; concurrency checks pass (loop limit, duplicate delivery, single run start, double tap); anonymous access to the new functions is refused.

### Handset results (Meta test number)
| Test | Result |
|---|---|
| MIHANI preview PDF and all five payment paths | PASS |
| EPS preview PDF, then first payment option | PASS |
| Product switching, repeated keyword, old buttons | PASS |
| Human takeover from the CRM inbox, then Resume bots | PASS |
| EPS direct-purchase button and the other four EPS payment options | **Not tested** |

### Speed
| 20 replayed requests (time until the send is handed to Meta) | Median before → after | P95 before → after | Database round trips |
|---|---|---|---|
| Button tap | 1902 → 636 ms | 2076 → 984 ms | 12 → 4 |
| Keyword with PDF | 2160 → 700 ms | 2341 → 1206 ms | 15 → 5 |

Measured from the development PC with the send intercepted. On real handset taps the app took about 1.5–1.8 s and Meta about 1.3 s more to accept. The gap with the replay has not been traced. **The targets (under 500 ms internal, under 1 s dispatch) are not met in real use**, and the server has not been measured.

## 1. Completed and tested

### Setup
| Item | Result |
|---|---|
| Dependencies (`npm ci`), Node 24 | PASS |
| Typecheck | PASS |
| Unit tests | PASS — 2027 / 2027 (before and after our changes) |
| Supabase migrations 001–070 applied to remote project (050 and 056 don't exist upstream) | PASS |
| `.env.local` generated (Supabase keys, random `ENCRYPTION_KEY` + `AUTOMATION_CRON_SECRET`, `META_APP_SECRET` filled by owner) | PASS |
| Auth: sign-up trigger creates profile + account; password sign-in; RLS blocks anon | PASS |
| `/api/health` (database ok) | PASS |
| Cron endpoints: 401 without secret, 200 with it | PASS |
| WhatsApp test number connected; webhook verified through a Cloudflare Quick Tunnel | PASS |
| Webhook security: wrong verify token → 403, unsigned POST → 401 | PASS |
| Inbound message received in inbox; outbound reply delivered | PASS |

### EPS Primaire sales-flow test (built entirely in the UI — no code)
Flow **"TEST - TH01 EPS Primaire sales"** (keyword `EPS`): welcome in Darija → product + price → buttons
**شراء الحزمة** / **معاينة الحزمة**.
- Buy → test payment instructions → tag `PURCHASE_INTENT`.
- Preview → sample PDF (test file) → tag `PREVIEW_SENT` → "buy after preview" button.

Automations (visual builder):
- **"TEST - EPS follow-up 1 min after preview"**: on `PREVIEW_SENT` added → wait 1 min → if no `PURCHASE_INTENT` → Darija follow-up.
- **"TEST - EPS payment reminder 1 min after purchase intent"** (made with *Duplicate*, then edited): on `PURCHASE_INTENT` added → wait 1 min → if no `PAYMENT_CONFIRMED` → Darija payment reminder.
- Tag `PAYMENT_CONFIRMED` = manual confirmation by an agent (separate from purchase intent).

| Live test (Meta test number) | Result |
|---|---|
| Preview branch: PDF delivered, tag set | PASS |
| Buy branch: payment text, tag set | PASS |
| Follow-up arrives 1 min after preview | PASS |
| Follow-up skipped when the customer bought first | PASS |
| Payment reminder arrives 1 min after purchase intent | PASS |
| Reminder cancelled when agent adds `PAYMENT_CONFIRMED` before it fires | PASS |
| Repeat `EPS` during an active run / double tap → no duplicate messages or tags | PASS |
| Repeat `EPS` after completion → no second follow-up (tag already present) | PASS |
| Create / edit / activate / deactivate / duplicate automations without code | PASS |

### Code fixes in `v0.1-stable`
- Searchable **tag picker** (`src/components/tags/tag-combobox.tsx`) replaces raw tag-ID inputs in the flow and automation builders. Root cause: the flow builder called a non-existent `/api/tags`; it now reads tags through the Supabase client.
- Automation condition step: the `tag_presence` operand uses the tag picker.
- **Arabic RTL**: inputs and textareas default to `dir="auto"`; message bubbles, lightbox, sidebar and composer render Darija right-to-left.
- **Toasts** moved to top-center so they no longer cover Save / Active controls.
- i18n strings added for en / ko / pt / es.

### Session 2 — re-test with the permanent token (2026-12-13, production build `npm start`)
A long-lived Meta **System User token** is saved in Settings → WhatsApp (never in the repo). All tests ran from a production build through a Quick Tunnel, with the local cron loop every 20 s.

| Test | Result |
|---|---|
| Token accepted by Meta (config check) | PASS |
| Webhook re-verified with the new tunnel URL; wrong verify token → 403; unsigned POST → 401 | PASS |
| `EPS` → Darija welcome + product/price buttons delivered | PASS |
| Preview → PDF delivered, `PREVIEW_SENT` set, follow-up delivered 1 min later (+17 s cron lag) | PASS |
| Buy → payment text delivered, `PURCHASE_INTENT` set, reminder delivered 1 min later (+15 s cron lag) | PASS |
| `PAYMENT_CONFIRMED` added 16 s after buy → reminder condition took the "confirmed" branch, no message | PASS |

Reply latency was 5–8 s; two early replies took ~13 s while the PC's network was slow (Supabase `ECONNRESET` in the logs at the same time).

### Session 3 — production deployment on an OVH VPS (2026-12-13)
The CRM now runs 24/7 on a VPS, **independently of the PC**. Server details (IP, domain, IDs) are kept out of this public repo; the config files are in `deploy/vps/` (see its README for redeploy, rollback and restore).

| Item | Result |
|---|---|
| Hardware (measured) | 2 vCPU (KVM, Haswell), 3.7 GiB RAM + 2 GB swap, 40 GB disk (17 % used) |
| OS updated + rebooted; ufw (SSH rate-limited, 80, 443); fail2ban; unattended security upgrades; root login off | PASS |
| SSH key login (via ssh-agent) | PASS |
| SSH password login **disabled** (after owner verified OVH KVM console access): server offers only `publickey`; a password attempt is refused; key login + sudo still work | PASS |
| Node 24.22.0 (checksum verified), standalone build on the server (106 s), systemd service `Restart=always` | PASS — app uses ~95–110 MB RAM |
| Secrets transferred over SSH into a root:app 640 file; temporary copies shredded; nothing printed or committed | PASS |
| HTTPS on the CRM subdomain (Let's Encrypt via Caddy), HTTP → HTTPS | PASS. One new DNS **A record (DNS only)** added with owner approval; no existing record changed |
| Public signup disabled in Supabase Auth (API returns `signup_disabled`); `/signup` redirects to `/login` | PASS |
| Supabase Auth Site URL set to the CRM domain (password-reset links) | PASS |
| Single scheduler: systemd timer every minute from localhost; cron paths return 404 publicly; no CRM Cloudflare worker; nothing running on the PC | PASS |
| Meta webhook (TH01 CRM test app) moved to the VPS domain and verified by Meta; wrong verify token → 403; unsigned POST → 401 | PASS |
| Live test (Meta test number): `EPS` → Darija welcome + product/price buttons in 4–5 s | PASS |
| Preview button → PDF delivered, `PREVIEW_SENT` set | PASS |
| Buy button → payment text, `PURCHASE_INTENT` set | PASS |
| Payment reminder delivered 1 min after purchase intent (+15 s scheduler granularity) | PASS |
| Preview follow-up correctly **skipped** (customer bought first); no duplicate messages or tags | PASS |
| Webhook processing time at the proxy: 8–37 ms | PASS |
| Nightly backup (tables + storage + config, 7 daily / 4 weekly): first run 37 tables, 223 rows, 1 file, 0 errors | PASS |
| Monitoring every 5 min (health, services, RAM, disk, cron result) + `sudo th01-status` | PASS |
| Reboot test: all services came back automatically, health 200 | PASS |

Not re-tested in session 3: the follow-up *delivery* branch (customer previews and does not buy). It passed in sessions 1–2 and uses the same scheduler path as the reminder that passed here.

### Session 4 — Coexistence safety layer (2026-12-14, built on dev, deployed to production the same day)
Goal: one commercial number shared by a person on the WhatsApp Business phone app, the CRM inbox, automations and AI (Meta "Coexistence"), without the CRM ever sending something it should not. **Garean and the commercial number were not touched.** Production now runs it with the Meta test number only.

**Dev isolation.** Separate Supabase project `th01-crm-dev` (free plan). The local `.env.local` now points at DEV; the production env is kept in `.env.production.backup`; dev DB password and the dev login are in `.env.dev.secrets`. All three are gitignored, owner-only (Windows ACL) and absent from git history. Dev holds migrations 001–072 and the Meta **test** number config only.

**What was built** (migrations `071_coexistence_safety.sql`, `072_outbound_reservation.sql`):
- **Outbound guard** on the single `/messages` choke point (`src/lib/whatsapp/outbound-guard.ts`, called from `postToMessagesEndpoint`). In order: global kill switch (env `WHATSAPP_OUTBOUND_KILL_SWITCH=on`, no DB) → per-number shadow mode → bot pause for automated origins → 24-hour window for free-form messages (templates exempt) → loop breaker (max 10 automated sends per recipient per 60 s). Fails closed. Every send is reserved in `outbound_audit` before the HTTP call and finalised `sent` / `failed`; blocked sends are audited with the reason.
- **Concurrency-safe loop breaker:** `outbound_reserve_send()` takes a per-(account, recipient) advisory lock, counts and inserts in one transaction, so parallel sends cannot all slip under the limit.
- **Origin tagging** (`human`, `api`, `automation`, `flow`, `ai`, `broadcast`, untagged = `system`) via AsyncLocalStorage around every sender; the outermost origin wins.
- **Phone-sent messages (`smb_message_echoes`):** mirrored into the inbox as agent messages with `source = business_app` ("Phone" badge), idempotent on `(conversation_id, message_id)`, never dispatched to flows/automations/AI. `history`, `smb_app_state_sync` and `account_update` are logged only.
- **Human takeover:** a reply from the CRM inbox or the phone sets `bot_paused_until = now + bot_pause_minutes` (default 720, 0 = off, never shortens a longer pause) and yields active flow runs. Inbound messages during a pause are stored but skip bot dispatch. Inbox banner "Bots paused until …" with **Resume bots**; "Resume AI" also lifts the pause.
- **Coexistence registration protection:** `/register` is refused when Meta reports `is_on_biz_app`; subscribing our app to a WABA with such a number is refused unless its id is in env `COEXISTENCE_ALLOW_SUBSCRIBE_WABA_IDS`. Saving a Coexistence number in Settings never registers it and starts it in **shadow mode**.
- **API:** `POST /api/conversations/[id]/bot-pause` (agent+), `GET/PATCH /api/whatsapp/safety` (read: agent+, write: admin+). **UI:** Settings → WhatsApp → "Messaging safety" card (shadow mode, pause minutes, kill-switch status). en/es/ko/pt.

**Tests**
| Test | Result |
|---|---|
| `npm run typecheck` / `npm run build` | PASS |
| `npm test` | PASS — 2070 tests (2027 before + 43 new: guard, echo parser, takeover, registration/config protection, concurrency) |
| End-to-end on dev (signed simulated webhooks + real dev DB, fake Meta) | **36/36 PASS**: bad signature rejected; inbound stored; echo mirrored + pause 720 min; duplicate echo stored once; bots skipped during pause; unknown number ignored; automation/AI blocked during pause, human allowed; shadow blocks human/broadcast/typing; kill switch; 24 h window (text blocked, template allowed); loop breaker; **25 parallel automated sends → exactly 10 reach Meta**; no reservation left pending; 6 parallel duplicate echoes → 1 row; simultaneous inbound + echo → both stored, pause set |
| Real Meta, test number only | PASS — read-only `is_on_biz_app=false`; shadow blocks before any HTTP call; live mode reaches Meta, which refuses a fictional 555-01xx recipient (#131030) so nothing was delivered |
| Browser (dev, localhost) | PASS — Messaging safety card renders and toggles shadow on/off; "Phone" badges and the pause banner show in the inbox; Resume bots clears the pause |

**Production deployment (2026-12-14, owner-approved, following `NEXT_TASK.md`)**
| Step | Result |
|---|---|
| Push `2263a29` + `f6b3c5e` (secret scan clean) | DONE |
| Fresh backup before any change (`th01-crm-2026-12-14-16-32.tar.gz`) | PASS — 37 tables parse, counts = summary = live DB, no errors; copy kept on the PC in `%USERPROFILE%\th01-crm-backups\` (owner-only, outside the repo) |
| Migrations 071 + 072 on prod (dry-run listed only these two) | DONE — test number config: `live`, not Coexistence, pause 720 min; `outbound_reserve_send` not callable by anon |
| VPS release `f6b3c5e` built on the server, `current` switched, service restarted | PASS — health 200, public 200, all services active, cron OK, no errors in the journal |
| Smoke tests on the deployed code (signed simulated webhooks, Meta test number, fictional recipient `+1 202-555-0142`) | **12/12 PASS**: bad signature rejected; new routes need auth; inbound stored; TEST flow reply passed the guard, reached Meta and was refused (#131030, nothing delivered); phone echo mirrored + pause 720 min; duplicate echo once; inbound during pause → no bot send; shadow mode blocks the bot before Meta |
| Clean-up | Smoke contact/conversation/messages/audit rows removed; data counts equal the pre-deploy backup; `outbound_mode` back to `live` |

Rollback was not needed. The browser UI was verified on dev, not on production (owner login not used).

---

## 2. Architecture and configuration
- **App:** Next.js 16.4.6 (App Router), React 19, TypeScript, Tailwind v4, next-intl. Read `node_modules/next/dist/docs/` before changing Next APIs (see `AGENTS.md`).
- **Data:** Supabase (Postgres + Auth + Storage, RLS), free plan. Private buckets: avatars, flow-media, chat-media. Membership via `profiles.account_id`.
- **WhatsApp:** Meta Cloud API. Webhook `POST /api/whatsapp/webhook` (HMAC with `META_APP_SECRET`). Dispatch order: flows → awaiting-reply resume → automations → AI (skipped while a conversation is under human takeover). Coexistence fields (`smb_message_echoes` etc.) are routed before message handling.
- **Outbound safety (session 4):** every `/messages` call passes `enforceOutboundPolicy` (kill switch, shadow mode, bot pause, 24 h window, loop breaker) and is audited in `outbound_audit`.
- **Scheduled jobs:** `GET /api/automations/cron` (resumes `wait` steps) and `GET /api/flows/cron` (sweeps stale runs), both need header `x-cron-secret`. In production the VPS systemd timer is the **only** scheduler (every minute). Do not run the local loop or a Cloudflare cron against the same database at the same time.
- **Production hosting (session 3):** VPS, Caddy → Next standalone on 127.0.0.1:3000, systemd. See `deploy/vps/README.md`.
- **Env keys** (`.env.local`, values never committed): `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `ENCRYPTION_KEY`, `META_APP_SECRET`, `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_APP_LOCALE`, `AUTOMATION_CRON_SECRET`. Optional (session 4): `WHATSAPP_OUTBOUND_KILL_SWITCH` (`on` blocks every outbound message; restart to apply), `COEXISTENCE_ALLOW_SUBSCRIBE_WABA_IDS` (comma-separated WABA ids our app may subscribe to although a number is on the Business app — leave empty).
- **Supabase CLI:** not on PATH. Use it through `npx supabase` with `--remote` for remote commands.

### Run locally
```bash
npm run dev                                   # http://localhost:3000 (hot reload, ~1–2 GB RAM)
# or, lighter: npm run build && npm start     # production build; rebuild after every code change
cloudflared tunnel --url http://localhost:3000 # temporary public URL → set Meta callback to <url>/api/whatsapp/webhook
# plus a loop calling both cron endpoints with x-cron-secret every 20–60 s
```
The Quick Tunnel URL changes every restart, so the Meta webhook callback must be updated each time.

---

## 3. Cloudflare Workers results (OpenNext) — see `deploy/cloudflare/`
Deployment files are kept in `deploy/cloudflare/` (wrangler config, OpenNext config, a `scheduled()` wrapper for the cron jobs, and a README with redeploy steps). The test worker was **deleted** after testing.

| Check | Result |
|---|---|
| OpenNext build of Next 16 | PASS |
| Bundle size | 17.4 MiB raw / 4.0 MiB gzip (limit 64 MiB on all plans) — PASS |
| Health, login page, webhook signature check, cron auth | PASS on real Cloudflare |
| Cloud Cron Trigger (every minute) resumes delayed automation jobs | PASS |
| WhatsApp send from Cloudflare (session 1, temporary user token) | FAIL — Meta `(#131005) Access denied` |
| WhatsApp send from Cloudflare (session 2, permanent System User token, minimal diagnostic Worker, egress CDG) | **PASS** — read 200, send 200; worker deleted afterwards |

Measured CPU on Cloudflare: webhook 3–6 ms; health 5–9 ms; login page 32–276 ms; cron run 27–221 ms.
**Workers Free caps CPU at 10 ms/request.** Pages and cron consistently exceed it, so Free is not reliable; **Workers Paid ($5 ≈ 50 MAD/month)** fits TH01's estimated usage (~11 M CPU-ms and ~180 k requests/month vs 30 M and 10 M included).

---

## 4. Blockers
1. ~~Meta `#131005 Access denied` from Cloudflare~~ — **resolved in session 2**: with the permanent System User token, both a phone-number read and a message send from a Cloudflare Worker returned 200. Cloudflare egress is not blocked; the failure was tied to the temporary user token. (Tested with a minimal Worker calling Graph API v21.0, not the full OpenNext app.)
2. ~~Hosting decision pending~~ — **resolved in session 3**: OVH VPS (purchased by the owner), deployed and tested.

## 5. Known bugs and limitations
- The "Not registered" banner was a false alarm for test numbers saved without a PIN (upstream issue #242). Registration later showed as Registered.
- The **"send webhook" automation step** uses undici raw sockets (`src/lib/webhooks/pinned-fetch.ts`) and is likely **incompatible with Cloudflare Workers** (untested).
- OpenNext warns it is not fully compatible with Windows. Build in WSL or CI for production.
- `/api/health` can report the database "unreachable" on a cold start (2 s probe timeout); a retry is fine.
- Supabase Free pauses after 7 days without activity (the every-minute cron on the VPS prevents this).
- Backups are stored on the VPS only (separate from Supabase, but not off-site). Copy them to the PC from time to time; free off-site storage is not set up.
- Monitoring alerts are written to the server's log/journal only (no email/SMS push). A free external uptime check could be added later with owner approval.
- The test WABA is also subscribed to another Meta app ("n8n"); left untouched.
- Invitations: with signup disabled, the owner creates new team members (Supabase → Authentication → Users → Add user) or re-enables signup briefly.
- SSH is key-only. Recovery path if the key is lost: OVH KVM console (verified by the owner). The firewall rate-limits SSH to 6 new connections per 30 s per IP; rapid repeated connections time out for ~30 s (not a ban; fail2ban bans after 5 failed logins for 1 h).
- `sshd` on Ubuntu 26.04 is socket-activated but keeps running: after changing its config, run `sudo sshd -t && sudo systemctl reload ssh`.
- Ubuntu's Caddy package is 2.6.x (security-patched by Ubuntu); the "no OCSP stapling" log line is harmless (Let's Encrypt ended OCSP).
- **Fixed (session 2):** endless page refresh in `next dev`. Next's dev MCP file log (`.next/dev/logs/next-development.log`) was seen by the Turbopack watcher as a change, so every page load caused a rebuild and full reload. Fix: `experimental.mcpServer: false` in `next.config.ts`.
- **Fixed (session 2):** `next dev` deleted `AGENTS.md` (with `agentRules: false` it strips its marker block); markers removed. `deploy/` is now excluded from `tsconfig.json`, so `npm run typecheck` passes again.
- `npm start` warns that it does not support `output: "standalone"`; locally it serves pages and static files correctly. For a VPS use `node .next/standalone/server.js` (copy `public/` and `.next/static/` next to it).
- On this PC (~12 GB RAM, often <2 GB free) the dev server was killed for low memory; prefer the production build for long WhatsApp tests.
- Pre-existing upstream lint warnings in `contact-sidebar.tsx`.
- Test data in the database (TEST flow, TEST automations, test tags, test contact) is intentionally kept. Remove it or deactivate it before real use.
- **Imported flows milestone, open points:**
  - EPS direct purchase and four of the five EPS payment options were not tested on a handset.
  - Takeover from the WhatsApp Business phone app was not retested with the new code (the test number is not linked to the app).
  - The fallback to the previous queries when `074` is absent has not been run against a database without it.
  - Migration `073` also raises the flow document limit; production keeps the old limit until it is applied, and one preview PDF is larger than that.
  - Media ids are cached in memory only: after a restart the documents are uploaded again.
  - Reply speed misses the target (see the milestone section).
- **Session 4 (Coexistence), open points:**
  - The `smb_message_echoes` parser follows Meta's documented format and has only seen simulated payloads; confirm on the real shared number while it is in **shadow mode**.
  - `history` (chat history import), `smb_app_state_sync` (contact sync) and `account_update` are logged, not processed. Contacts saved only on the phone appear in the CRM when they first message.
  - Media sent from the phone is mirrored only if the echo carries a media id the token can fetch (same path as inbound media; untested with real echoes).
  - The 24-hour window uses `conversations.last_inbound_at`; a send to a recipient with no conversation is treated as "window closed" (templates still allowed).
  - Shadow mode / pause changes apply to the next send; a send already past the guard (milliseconds) completes. The kill switch needs a service restart.
  - A crash between reservation and finalisation leaves an `outbound_audit` row `pending`; it only counts toward the loop limit for 60 s.
  - In `next dev` the first request to a new route compiles for several seconds (UI looks idle); not an issue in the production build.
  - `outbound_audit` grows by one row per send; no retention job yet.
  - The same recipient can be stored as `+1…`, `1…` or a national variant (phone-variant retries); audit queries should match on the last digits.
  - A real phone-to-phone check with the allow-listed test handset (owner's phone) was not done; the smoke tests used a fictional recipient so nothing was delivered.

## 6. Next steps (in order)
-1. Imported flows: finish the untested EPS paths, then decide on production (migrations `073` and `074`, code, flow import, activation), each only with owner approval. See `NEXT_TASK.md`.
0. ~~Session 4 deployment~~ — done 2026-12-14. Next: owner's hands-on check with the test handset, then the commercial-number decision (see `NEXT_TASK.md`).
0c. **2026-12-14 17:00 UTC — release `7cd04f8` deployed, global kill switch ON.** Production checks 8/8 PASS (simulated signed webhooks, fictional recipient, data cleaned up): with the kill switch the TEST flow's reply was blocked before Meta (journal `BLOCKED kill_switch origin=flow`); in shadow mode an "EPS" message was stored with no flow run, no automation, no send attempt (journal: receive-only skip), and a phone echo was mirrored. AI is not configured in production, so it was not exercised live; it sits behind the same gate. Not subscribed to the commercial account.
0f. **2026-12-14 17:52 UTC — controlled LIVE test PASSED and CLOSED** (release `fc986d0`): from the owner's phone, flow text, buttons, PDF, delayed automation, CRM manual message and Business-app takeover all worked; 0 sends to any other recipient; Garean untouched. Live cancellation of a pending follow-up was not exercised (tag already applied); it is covered by tests. Kill switch ON again, TH01TEST deactivated, allowlist kept. Details: `NEXT_TASK.md` §3.
0e. **Live messaging test — prepared, awaiting approval** (2026-12-14): server recipient allowlist + shadow test lane + takeover cancels pending automations (local commit, not deployed); inactive `TH01TEST` flow cloned into the commercial workspace; dev E2E 16/16. Steps: `NEXT_TASK.md` §3.
0d. **2026-12-14 17:10 UTC — commercial WABA connected in RECEIVE-ONLY mode (owner-approved).** Pre-checks: separate empty workspace (1 owner), system user TH01 CRM has MANAGE on the WABA, only Garean subscribed, `smb_message_echoes` on (history/state sync off), kill switch ON. Actions: config saved first in the new workspace (`shadow`, Coexistence, media copying OFF), then the only Meta write: `POST subscribed_apps` for our app. Result: subscribed apps = **TH01 CRM + Garean**; number unchanged (Coexistence, CLOUD_API, CONNECTED; no register/migration). The server allow-list was NOT added (Settings still cannot subscribe/re-subscribe). Live result: real customer message received, **phone-sent echoes received and mirrored** (answers the undocumented question: a second app does get `smb_message_echoes`), 0 CRM sends, 0 outbound attempts, 0 flow runs, 0 automation logs, 0 errors; one `account_update WEBHOOK_CONFIG_UPDATED` event logged. Rollback = `DELETE /{waba}/subscribed_apps` with our token (Garean unaffected), see NEXT_TASK.md.
0b. **Commercial receive-only test — prepared, awaiting approval** (2026-12-14): read-only checks show only Garean subscribed, our system user has no access to the commercial WABA, our app lacks the `smb_message_echoes` field. Shadow mode made receive-only (local commit, not deployed). Exact owner steps, test and rollback: `NEXT_TASK.md` §2.
1. ~~Long-lived Meta System User token~~ — done in session 2; all WhatsApp tests pass.
2. ~~Hosting~~ — done in session 3 (VPS). Remaining ops items: ~~confirm KVM access, then disable SSH password login~~ (done); copy backups off-site periodically; remove or deactivate test data before real use.
3. Simplify and customize TH01 CRM (branding, Darija-first UI text, remove unused modules) without breaking WACRM features. Re-run `npm run typecheck` and `npm test` after each change.
4. Design a hybrid AI sales agent (Darija, Arabizi, French): rules and flows first, with AI fallback and human handoff. Not enabled until approved.

- 2026-12-17: T-007 (Smart Follow-ups UI) **done**: QA-014 and QA-015 findings fixed, QA-016 PASS on c81d2fc (development scope; mocked Supabase payloads and month rollover checked; browser timers and a real database not tested). Responsive check at 320/375 (LTR, RTL, empty states) found no overflow.
- 2026-12-17: T-015 (opt-out reliability, QA-013) implemented, in independent review (QA-017). A lookup error is never "unmatched"; opt-outs are recorded before the webhook response with bounded retries, and a persistent failure answers 503 so Meta redelivers (idempotent). No migration, nothing deployed. Started ahead of T-006 closure by owner exception.
- 2026-12-17: T-015 passed QA-018 (development scope); formal closure waits for the full QA-013 report. T-005 resumed and in review (QA-019): exact period coverage, unresolved accounts block, complete keyset pagination; reconciliation still disabled by default; no migration, nothing deployed, no live Meta.

### T-014 DEV dry run (2026-12-17, in review)
QA-022: transactional, rolled-back dry run of the reviewed candidate migration 080 on DEV: 119/119; DEV unchanged afterwards (verified). Migration 080 is not in the repository migrations and not applied. Concurrency untested. Production unchanged.

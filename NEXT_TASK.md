# Next task — after the imported-flows development milestone

_Updated 2026-12-15. **Deployed:** VPS release `fc986d0`, production database at migration 072. Migrations 073–078 are in the repository but **not deployed**. Details: `PROJECT_STATUS.md`._

## Phase 5.3 (smart follow-ups) — database layer on dev, runner not started
Details and results: `PROJECT_STATUS.md` → "Phase 5.3". Migrations `078` and `079` are applied to **dev only**; checks: `scripts/followups-dev/README.md`. Next, in order:
1. T-003 (status webhook pricing): TypeScript done; migration 079 applied to dev and tested (dry run 29/29, concurrency 6/6). **Open:** independent QA of that evidence, then `done`. Production later: apply 078 and 079 together. See `.agents/HANDOFF.md`.
2. ~~Runner in the automations cron~~ done (T-004, QA-010 PASS on 2a489cc; development scope only).
3. Daily `pricing_analytics` reconciliation (`quota_apply_reconciliation`); until then shared-number follow-ups stay blocked as "quota uncertain".
4. "Order stage" automation step and `user_preferences` opt-out webhook.
5. UI (settings, rules, order tab, tasks, log).
6. Owner-approved handset test (free in-window path only). Production later: apply 073 to 078 before the code, deploy with the kill switch ON.

Rules unchanged: no paid templates, no automatic send after last customer message + 23 h, max 2 per order, never resend an uncertain outcome. Production, VPS, Garean and the kill switch (ON) are untouched.

## Phase 5.2 (orders) — built on dev, awaiting review
Details: `PROJECT_STATUS.md`. Next:
1. ~~Handset check of the order stages~~ passed 2026-12-15 (`PROJECT_STATUS.md`). To repeat any handset test use `docs/dev-webhook-tunnel.md` (named tunnel; start it only for the test, clear the test number's webhook override afterwards).
2. Phase 5.3 (follow-ups, AI) only after approval.

## Phase 5.1 (product catalog) — built on dev, awaiting review
Details: `PROJECT_STATUS.md`. Next:
1. Handset check on dev: each payment message shows its account digits in the right order.
2. Phase 5.2 (orders) after approval.
3. Later, production, each step approved: apply `073` to `078` **before** the code, deploy with the kill switch ON, create the commercial workspace's catalog, import the flows as drafts.

**Warning:** the Supabase CLI in this repo is linked to **production**. For dev use `npx supabase db push --db-url <dev>`, never a plain `db push`.

## Current state
| Where | State |
|---|---|
| GitHub `th01/setup-fixes` | Pushed, including the imported-flows milestone |
| Prod Supabase | Migrations 001–072; test number `live`, not Coexistence, bot pause 720 min |
| VPS (`crm.th01taalim.online`) | `current` → `releases/fc986d0`; previous `7cd04f8`, `f6b3c5e`, `40d629d` kept |
| **Global kill switch** | **ON** (restored 2026-12-14 17:52 UTC after the live test). `WHATSAPP_OUTBOUND_ALLOWED_RECIPIENTS` = owner test number (kept as second layer). |
| Dev Supabase (`th01-crm-dev`) | Migrations 001–079, test number, used by the local `.env.local` |
| Backup before the deploy | `/var/backups/th01-crm/daily/th01-crm-2026-12-14-16-32.tar.gz` + PC copy in `%USERPROFILE%\th01-crm-backups\` |
| Commercial WABA | **Connected receive-only since 2026-12-14 17:10 UTC**: our app subscribed alongside Garean, separate workspace, shadow mode, media copying off, kill switch ON. Inbound + phone echoes verified. |
| Garean | Untouched, still subscribed |

## Imported sales flows — development milestone closed (2026-12-14)
Results and limitations: `PROJECT_STATUS.md` → "Development milestone". Both flows are **draft** in development; the test number's webhook is back to the app default. Nothing was deployed.

Next, in order:
1. Handset test of the untested EPS paths: direct-purchase button, then the Attijari, BMCE, Cash Plus and AUTRE BANK options.
2. Run the fallback path against a database without `074`.
3. Owner decision on production. If approved: apply `073` then `074` (dry run first, before the code), deploy with the kill switch ON, then import the flows as drafts. Activation is a separate approval.
4. Measure reply time on the server before optimising further.

Restarting a handset test needs owner approval: it redirects the test number's webhook to this PC (webhook path only) and activates the drafts in development; undo both afterwards.

## 1. Owner check with the test handset (earlier list; takeover and Resume bots passed 2026-12-14, shadow mode not rechecked)
Not done by Claude (it would deliver real messages to the owner's phone):
1. From the allow-listed test phone, write to the Meta test number → message appears in the inbox.
2. Reply from the inbox → delivered; banner **"Bots paused until …"** appears; **Resume bots** clears it.
3. Settings → WhatsApp → **Messaging safety**: turn **Shadow mode** on, reply from the inbox → refused, nothing delivered → turn it off.
4. Send `EPS` → the TEST flow answers (no pause active).

## 2. Commercial number — controlled RECEIVE-ONLY test (STARTED 2026-12-14 17:10 UTC, owner-approved; steps 1–11 done)

### Findings (read-only, GET only)
| Check | Result |
|---|---|
| Apps subscribed to the commercial WABA | **Garean only**; our app is not subscribed |
| Commercial number | `is_on_biz_app=true`, `CLOUD_API`, CONNECTED (Coexistence via Garean); WABA health BLOCKED for sending (no payment method / unverified business) — inbound is not affected |
| Our system-user token on that WABA | **No assigned access**: 0 assigned WhatsApp accounts, management/messaging scopes list no target for it. Reads work only through the earlier partial grant. A subscribe POST would most likely fail with 403 until access is granted. |
| Our app's webhook fields | `messages`, `account_update` and others; **missing `smb_message_echoes`** (also `history`, `smb_app_state_sync`) |
| Code: shadow mode | Sends were blocked, but flows/automations still ran on inbound. **Fixed locally (not deployed):** shadow mode is now receive-only, i.e. no flow, automation or AI dispatch. Verified on dev. |
| Code: Settings save | Detects Coexistence → never `/register` → **subscribes our app automatically only if the WABA id is in `COEXISTENCE_ALLOW_SUBSCRIBE_WABA_IDS`**, otherwise 409 and nothing is saved → saves the number in **shadow** mode. The subscribe POST is the only write to Meta. |
| Code: one number per CRM workspace | `whatsapp_config` is UNIQUE per account; saving the commercial number in the current workspace would replace the test number |
| Code: Reset configuration | Deletes the DB row only; it does **not** unsubscribe from Meta (rollback must do that explicitly) |

### What Meta documents (official pages, 2026-12-14)
- **Default delivery:** when no Conversation Routing is configured, "every responder connected to a WhatsApp account receives every inbound message." So, documented, subscribing our app does not take messages away from Garean. ([Conversation routing overview](https://developers.facebook.com/documentation/business-messaging/whatsapp/conversation-routing/overview/))
- **Conversation Routing:**
  - The business configures it, UI-only in Meta Business Suite; there is no public API.
  - If it is configured, the thread owner gets `messages`, and other apps get only the `standby` field (`standby.messages`, `standby.message_echoes`), and only after the business grants standby visibility and the app subscribes to it.
  - **Our webhook does not process `standby` yet.** ([get-started](https://developers.facebook.com/documentation/business-messaging/whatsapp/conversation-routing/get-started/), [standby webhook](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/standby/))
- **Coexistence:**
  - The WABA becomes a backward-compatible Messaging account.
  - Echoes of phone-sent messages arrive as `smb_message_echoes`.
  - Fixed 20 mps; groups, disappearing and view-once messages, broadcast lists and calls are unavailable.
  - **Not documented:** whether a second app, not the onboarding partner, receives `messages` / `smb_message_echoes` for a Coexistence number. This is what the test must prove. ([Onboard Business app users](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users/))
- **Multi-Solution Conversations:** closed beta, excludes WhatsApp Business app numbers. Not applicable. ([MSC](https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/multi-solution-conversations))
- **WAME (account model):**
  - Existing WABA IDs become Messaging account IDs.
  - Apps "continue to subscribe" with that ID.
  - No change needed for this test. `messaging_account_id` and new endpoints come in H1 2027.
  ([Account model evolution](https://developers.facebook.com/documentation/business-messaging/whatsapp/account-model-evolution))

### Exact changes required (in order; each needs approval)
**A. Owner, in Meta (Claude cannot do these):**
1. **Business Suite → Conversation Routing for the commercial number:** confirm it is **not configured**. Do not change it, because that would affect Garean. If it is configured, stop: our app would only get `standby` webhooks, which the CRM does not handle yet.
2. **Business settings → System users → "TH01 CRM" → Assign assets → WhatsApp accounts:** grant the commercial account with the minimum permission that allows managing app subscriptions, "Manage" / full control. Meta does not document a narrower one. If the WABA's business differs from the app's business, share the account first.
3. **App Dashboard → TH01 CRM → WhatsApp → Configuration → Webhook fields:** subscribe **`smb_message_echoes`** only. Leave `history` and `smb_app_state_sync` off to avoid importing past chats and contacts. This is app-wide: the test number also gets echoes, which is harmless.
4. **Supabase → Authentication → Add user:** a separate CRM workspace for the commercial number, e.g. `commercial@…`. This keeps the test number, the TEST flow/automations and customer data apart. Alternative: replace the test number in the current workspace (not recommended).

**B. Claude, after approval:**
5. ~~Deploy the receive-only commit~~ — done (`7cd04f8`, 2026-12-14). Push to GitHub still pending approval.
6. Run a fresh backup and copy it to the PC.
7. `/etc/th01-crm/env`: kill switch already ON; add `COEXISTENCE_ALLOW_SUBSCRIBE_WABA_IDS=<commercial WABA id>`, then `sudo systemctl restart th01-crm`. Verify `kill_switch: true` in Settings.
8. In the new workspace, Settings → WhatsApp:
   - Enter the commercial phone number id, WABA id and the system-user token. Leave the **PIN empty**.
   - Save → expect "Coexistence", **no `/register`**, our app subscribed, **Shadow mode ON**.
   - Then switch **Keep inbound attachments** off, so customer media is not copied during the test.
   - The only Meta write in this step is `POST /{waba}/subscribed_apps` (our app only).
9. GET `subscribed_apps` → expect **Garean + TH01 CRM**.

**C. Test (owner + Claude):**
10. From a personal phone, write to the commercial number. It must appear in Garean, on the Business app **and** in the CRM.
11. Reply from the Business app. The echo must appear in the CRM with the "Phone" badge (undocumented for a second app, so this is the key result).
12. Check: no outbound request (journal shows no Meta `/messages` call; kill switch), no flow runs or automation logs in the new workspace, Garean unchanged.

### Rollback (reversible, about 5 min)
1. Unsubscribe **our app only**: `DELETE /{commercial-waba}/subscribed_apps` with our token. Garean's subscription is separate and untouched. Verify with GET: Garean only.
2. In the commercial workspace: Settings → Reset configuration (DB row only).
3. Delete the test data, i.e. that workspace's contacts, conversations and messages, or the whole workspace user. Backups made during the test keep it until rotation; delete those archives if required.
4. `/etc/th01-crm/env`: remove `COEXISTENCE_ALLOW_SUBSCRIBE_WABA_IDS`. Keep or remove the kill switch, then restart.
5. Optional, owner: remove the `smb_message_echoes` field and revoke the system user's access to the commercial WABA.

No `/register`, deregistration, migration, routing change or Garean change happens at any step.

## 3. Commercial number — controlled LIVE messaging test (PASSED and CLOSED 2026-12-14)

### What is ready
- **Server recipient allowlist** (`WHATSAPP_OUTBOUND_ALLOWED_RECIPIENTS`, comma-separated international numbers):
  - When set, every account can send **only** to those numbers, whatever the origin (inbox, flow, automation, AI, broadcast, API).
  - Read receipts and typing indicators are also blocked, because they carry no recipient.
  - A malformed value blocks everything. Blocked sends are audited as `recipient_not_allowed`.
- **Shadow-mode test lane:** while the allowlist is set, an allowlisted number is processed normally (flows, automations, replies) even in shadow mode. Every other contact stays receive-only (stored, no bot, no send).
- **Takeover now also cancels pending automated replies:** delayed or waiting automation steps for the contact are set to `expired`, in addition to pausing bots and stopping the active flow run.
- Settings → Messaging safety shows the restriction and the number count; it never shows the numbers.
- **Commercial workspace:** inactive clone of the TEST flow (keyword **`TH01TEST`**: text → buttons → PDF → buttons) and its 2 tag automations (1-minute delayed follow-ups). Flow is draft, automations are off.
- Dev E2E 16/16, with sends intercepted by a fake Meta: non-allowlisted stays receive-only; allowlisted gets text + buttons + PDF; duplicate webhook is ignored; the phone echo pauses bots, stops the flow and expires the pending automation; nothing is sent during the pause; nothing goes to any other number; no subscribe/register calls.
- Meta health: the payment-method error blocks only **business-initiated** (template) conversations. Replies within 24 h of the test number's message are allowed. Display name not yet approved, so the messaging limit is low.

### Owner, before approval
1. Give the **personal test number** (international format) in chat. It goes only into `/etc/th01-crm/env`, never into the repo.
2. **Garean must not reply to that test contact:** check that no Garean chatbot, welcome or away message or keyword rule answers it (pause or exclude the contact in Garean). The CRM cannot see Garean's API replies. During the test, reply only from the Business app, not from Garean.

### Claude, after approval
1. Deploy the commit, take a backup, and add `WHATSAPP_OUTBOUND_ALLOWED_RECIPIENTS=<test number>` to `/etc/th01-crm/env`. Restart with the **kill switch still ON**, then check that the safety card shows "restriction ON (1)".
2. Remove the kill switch and restart. Signed simulated webhook from a fictional number → stored, no bot, no send (`recipient_not_allowed` / receive-only).
3. Activate the `TH01TEST` flow and the 2 automations in the commercial workspace. The commercial number stays in **shadow mode**.

### Test (owner phone + Claude watching)
| # | Action | Expected |
|---|---|---|
| T1 | Test phone sends `TH01TEST` | CRM replies with text + buttons; they also appear in the WhatsApp Business app |
| T2 | Tap the PDF button | PDF received, then buttons; tag applied |
| T3 | Wait 1 min | Automated follow-up arrives (automation reply) |
| T4 | In the CRM inbox, send a manual message | Delivered; visible in the Business app; bots pause |
| T5 | Resume bots; `TH01TEST` → PDF button, then **within 1 min** reply from the Business app | Takeover: bots paused, flow stopped, scheduled follow-up **never** arrives |
| T6 | Send `TH01TEST` during the pause | Stored, no automated reply |
| T7 | Throughout | No message to any other contact; `outbound_audit` rows all go to the test number; Garean silent for the test contact |

### Result — LIVE TEST PASSED and CLOSED (2026-12-14, 17:39–17:52 UTC, owner-approved)
- Release `fc986d0` deployed (backup `th01-crm-2026-12-14-17-37` clean). Allowlist = owner's personal test number only (in `/etc/th01-crm/env`, not in the repo).
- Pre-checks with the kill switch off, fictional numbers: commercial customer stays receive-only; a flow reply to a non-allowlisted number was blocked (`recipient_not_allowed`). 5/5.
- Owner phone, from the watcher and audit log:

| Test | Evidence |
|---|---|
| T1 keyword | flow text + buttons sent (`sent:flow`) |
| T2 PDF button | document + second buttons sent; tag applied, follow-up scheduled |
| T3 automation reply | `sent:automation:text` about 2 min after the tag (cron runs every minute) |
| T4 CRM manual message | `sent:human:text`; bots paused (source crm); flow run → `paused_by_agent`; owner confirmed it appeared in the Business app |
| T5 phone takeover | echo mirrored; bots paused (business_app); active run → `paused_by_agent` |
| T6 keyword during pause | stored, no reply (journal: pause skip) |
| Isolation | **0** sends to any other recipient (allowed 0 / blocked 0); 2 receive-only skips; Garean untouched |

- **Not exercised live:** T5's second PDF tap scheduled no new follow-up, because the contact already had the tag (`tag_added` fires once). So live cancellation of a *pending* automated reply was not proven. It is covered by unit tests and dev E2E (status `expired`). To prove it live: remove the tag from the test contact first.
- First `TH01TEST` at 17:42 was correctly ignored: the conversation was still paused from the receive-only test's phone reply (720 min). The owner resumed bots in the CRM.
- Journal: no app errors. The service's "exit-code 143" lines are SIGTERM from the 3 planned restarts (NRestarts=0).
- **Closed 17:52 UTC:** kill switch ON again (`env.bak-pre-close` saved); `TH01TEST` flow → draft, 2 automations off. The allowlist is **kept** as a second layer, so a future kill-switch-off still sends only to the test number. Commercial number: still subscribed alongside Garean, shadow mode, receive-only.

### Rollback / end of test
- Kill switch back ON and restart. This stops all sends immediately.
- Then deactivate the flow and automations, remove the allowlist line and restart.
- Delete the test contact's data if wanted.
- The subscription and receive-only mode stay as they are (see §2 rollback to remove them).

## Operations reference
- **Rollback code:** `sudo ln -sfn /opt/th01-crm/releases/40d629d /opt/th01-crm/current && sudo systemctl restart th01-crm` (migrations 071/072 are additive and can stay).
- **Emergency stop of all outbound messages:** add `WHATSAPP_OUTBOUND_KILL_SWITCH=on` to `/etc/th01-crm/env`, then `sudo systemctl restart th01-crm`. Remove the line and restart to undo.
- **Per-number stop without restart:** Settings → WhatsApp → Messaging safety → Shadow mode.
- **Audit:** table `outbound_audit` (`decision` = pending / sent / failed / blocked, `reason`).
- **Redeploy:** `deploy/vps/README.md` → "Redeploy a new version". Apply new migrations before switching the release.

## Remaining issues (not blocking)
- Phone echo payload only verified with simulated data (step 2, C.11).
- `standby` webhook (Conversation Routing) not handled.
- `history` / `smb_app_state_sync` / `account_update` are logged, not processed.
- No retention job for `outbound_audit`.
- Backups are on the VPS + one manual PC copy; no automatic off-site copy.
- Upstream lint warnings (unused imports) untouched.

- T-005 (pricing analytics reconciliation): code and mocked tests written; in independent review. Live verification items are listed in PROJECT_STATUS.md. Do not start T-006 before QA.

- T-005 deferred by the owner (QA-012 findings unresolved, reconciliation disabled); mandatory before production release and final acceptance (T-008 depends on it).
- T-006 (order-stage step, opt-out webhook): implemented, in independent review. T-007 (UI) may start after T-006 QA; it does not depend on T-005.

- WIP 2026-12-17: T-007 UI in progress (see `.agents/HANDOFF.md` WIP checkpoint). T-015 (opt-out reliability) tracked, release-blocking. T-005 deferred, release-blocking.
- T-007 now in independent review (QA-014 next). Then T-015, then T-008 (needs T-005).

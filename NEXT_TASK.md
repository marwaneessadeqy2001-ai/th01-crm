# Next task — deploy the Coexistence safety layer (session 4)

_Prepared 2026-12-14. Nothing below has been run. Each step needs the owner's explicit approval._
_Background, test results and open points: `PROJECT_STATUS.md` → "Session 4"._

**Scope:** production database + VPS, **Meta test number only**.
**Out of scope (separate, later decision):** connecting or subscribing the commercial WABA, registering the commercial number, anything in Garean.

## Current state
| Where | State |
|---|---|
| Branch `th01/setup-fixes` | Session 4 committed **locally**, not pushed |
| Dev Supabase (`th01-crm-dev`) | Migrations 001–072, test number, 36/36 E2E PASS |
| Prod Supabase | Migrations 001–070 (no session 4) |
| VPS (`crm.th01taalim.online`) | Release `40d629d` (no session 4) |

## Order matters
Apply the **migrations before the code**. The new code fails closed: without the `outbound_mode` column and the `outbound_reserve_send()` function every outbound message would be blocked (`policy_unavailable`). The migrations are additive, so the old release keeps working on the migrated database (safe rollback).

## Steps (each needs approval)

### 1. Push the branch
```bash
git push origin th01/setup-fixes
```
Re-check first that no `.env*` file, token, project ref or phone number is in the commits (`git log -p origin/th01/setup-fixes..HEAD`).

### 2. Apply migrations 071 + 072 to PRODUCTION
Use the production connection from `.env.production.backup` / the Supabase dashboard (never print the password):
```bash
npx supabase db push --db-url "postgresql://postgres.<prod-ref>:<password>@aws-1-<region>.pooler.supabase.com:5432/postgres" --include-all --dry-run   # must list only 071 and 072
npx supabase db push --db-url "…same…" --include-all
```
Expected result: the test-number config gets `outbound_mode = 'live'`, `is_coexistence = false`, `bot_pause_minutes = 720`, so behaviour is unchanged apart from the new protections.

### 3. Deploy the release on the VPS
Follow `deploy/vps/README.md` → "Redeploy a new version" with the new commit SHA (build on the server, switch the `current` symlink, restart `th01-crm`). Keep `WHATSAPP_OUTBOUND_KILL_SWITCH` and `COEXISTENCE_ALLOW_SUBSCRIBE_WABA_IDS` **unset** in `/etc/th01-crm/env`.

### 4. Verify in production (test number)
- `sudo th01-status` → services up, `/api/health` 200.
- Settings → WhatsApp → **Messaging safety** card shows Live, 720 min, kill switch off.
- From the allow-listed test phone: send a message → it appears in the inbox; reply from the inbox → delivered; banner "Bots paused until …" appears; **Resume bots** clears it.
- Turn **Shadow mode** on → an inbox reply is refused (nothing delivered) and an `outbound_audit` row `blocked / shadow_mode` exists → turn it off again.
- Existing TEST flow / automations still answer when no pause is active.
- `journalctl -u th01-crm --since "10 min ago" | grep -E "outbound-guard|webhook"` shows no unexpected `BLOCKED`.

### Rollback
Code: point `/opt/th01-crm/current` at `releases/40d629d` and `sudo systemctl restart th01-crm` (the migrations can stay).
Emergency stop for all outbound messages: add `WHATSAPP_OUTBOUND_KILL_SWITCH=on` to `/etc/th01-crm/env`, then `sudo systemctl restart th01-crm`.

## Later — commercial number (do NOT start without a separate owner decision)
1. Owner decides the switch from Garean and approves subscribing our app to the commercial WABA (Garean stays connected until then).
2. Save the commercial number in Settings: the CRM detects Coexistence, never calls `/register`, and starts it in **shadow mode**. Subscribing needs the WABA id in `COEXISTENCE_ALLOW_SUBSCRIBE_WABA_IDS` (server env), which is a deliberate step.
3. Observe in shadow mode for a few days: phone-sent echoes mirrored, pause banner, no outbound. Confirm the real echo payload matches the parser.
4. Only then switch to Live, with automations/AI re-checked for that number.

## Remaining issues to consider (not blocking the deploy)
- Echo payload only verified with simulated data (see step 3 above).
- `history` / `smb_app_state_sync` / `account_update` are logged, not processed.
- No retention job for `outbound_audit`.
- Upstream lint warnings (unused imports) untouched.

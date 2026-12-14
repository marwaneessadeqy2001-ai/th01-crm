# Next task — after the Coexistence safety deployment

_Updated 2026-12-14. Session 4 (Coexistence safety layer) is **deployed**: VPS release `f6b3c5e`, production database at migration 072, smoke tests 12/12 PASS. Details: `PROJECT_STATUS.md` → "Session 4"._

## Current state
| Where | State |
|---|---|
| GitHub `th01/setup-fixes` | Pushed (includes `2263a29`, `f6b3c5e`) |
| Prod Supabase | Migrations 001–072; test number `live`, not Coexistence, bot pause 720 min |
| VPS (`crm.th01taalim.online`) | `current` → `releases/f6b3c5e`; previous `releases/40d629d` kept |
| Dev Supabase (`th01-crm-dev`) | Migrations 001–072, test number, used by the local `.env.local` |
| Backup before the deploy | `/var/backups/th01-crm/daily/th01-crm-2026-12-14-16-32.tar.gz` + PC copy in `%USERPROFILE%\th01-crm-backups\` |
| Commercial WABA / Garean | **Untouched** |

## 1. Owner check with the test handset (recommended next, ~10 min)
Not done by Claude (it would deliver real messages to the owner's phone):
1. From the allow-listed test phone, write to the Meta test number → message appears in the inbox.
2. Reply from the inbox → delivered; banner **"Bots paused until …"** appears; **Resume bots** clears it.
3. Settings → WhatsApp → **Messaging safety**: turn **Shadow mode** on, reply from the inbox → refused, nothing delivered → turn it off.
4. Send `EPS` → the TEST flow answers (no pause active).

## 2. Commercial number (separate decision — do NOT start without explicit owner approval)
1. Owner decides the switch from Garean and approves subscribing our app to the commercial WABA (Garean stays connected until then).
2. Add the WABA id to `COEXISTENCE_ALLOW_SUBSCRIBE_WABA_IDS` in `/etc/th01-crm/env`, restart `th01-crm`.
3. Save the commercial number in Settings: the CRM detects Coexistence, never calls `/register`, and starts it in **shadow mode**.
4. Observe in shadow mode for a few days: real phone echoes mirrored correctly (confirm the payload matches the parser), pause banner, zero outbound.
5. Only then switch to Live, after re-checking automations / flows / AI for that number.

## Operations reference
- **Rollback code:** `sudo ln -sfn /opt/th01-crm/releases/40d629d /opt/th01-crm/current && sudo systemctl restart th01-crm` (migrations 071/072 are additive and can stay).
- **Emergency stop of all outbound messages:** add `WHATSAPP_OUTBOUND_KILL_SWITCH=on` to `/etc/th01-crm/env`, then `sudo systemctl restart th01-crm`. Remove the line and restart to undo.
- **Per-number stop without restart:** Settings → WhatsApp → Messaging safety → Shadow mode.
- **Audit:** table `outbound_audit` (`decision` = pending / sent / failed / blocked, `reason`).
- **Redeploy:** `deploy/vps/README.md` → "Redeploy a new version". Apply new migrations before switching the release.

## Remaining issues (not blocking)
- Phone echo payload only verified with simulated data (step 2.4).
- `history` / `smb_app_state_sync` / `account_update` are logged, not processed.
- No retention job for `outbound_audit`.
- Backups are on the VPS + one manual PC copy; no automatic off-site copy.
- Upstream lint warnings (unused imports) untouched.

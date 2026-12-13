# TH01 CRM — Project Status

_Last updated: 2026-12-13 (session 3: VPS production deployment). Stable checkpoint: tag `v0.1-stable` (commit `f771d79`) on branch `th01/setup-fixes`; deployed commit `40d629d`._

TH01 CRM is an internal WhatsApp CRM for TH01 Taalim, a fork of [WACRM](https://github.com/ArnasDon/wacrm) (MIT licence, kept).
Goal: replace Garean (300 MAD/month) with 0 MAD setup and ≤ 50 MAD/month hosting.

> **This repository is public.** Never commit `.env*`, `.dev.vars`, tokens, keys, project refs or phone numbers.
> Secrets live only in the local `.env.local` (gitignored) and in the CRM database (encrypted).

## Ground rules (still in force)
- Do not modify Garean or the production WhatsApp number. Use only the Meta **test** number.
- No purchases or paid tiers without explicit owner approval.
- No AI features enabled yet. No full UI redesign yet.
- Do not modify global Git config. Repo-local identity: `TH01 Taalim` + GitHub noreply email.

---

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

---

## 2. Architecture and configuration
- **App:** Next.js 16.4.6 (App Router), React 19, TypeScript, Tailwind v4, next-intl. Read `node_modules/next/dist/docs/` before changing Next APIs (see `AGENTS.md`).
- **Data:** Supabase (Postgres + Auth + Storage, RLS), free plan. Private buckets: avatars, flow-media, chat-media. Membership via `profiles.account_id`.
- **WhatsApp:** Meta Cloud API. Webhook `POST /api/whatsapp/webhook` (HMAC with `META_APP_SECRET`). Dispatch order: flows → awaiting-reply resume → automations.
- **Scheduled jobs:** `GET /api/automations/cron` (resumes `wait` steps) and `GET /api/flows/cron` (sweeps stale runs), both need header `x-cron-secret`. In production the VPS systemd timer is the **only** scheduler (every minute). Do not run the local loop or a Cloudflare cron against the same database at the same time.
- **Production hosting (session 3):** VPS, Caddy → Next standalone on 127.0.0.1:3000, systemd. See `deploy/vps/README.md`.
- **Env keys** (`.env.local`, values never committed): `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `ENCRYPTION_KEY`, `META_APP_SECRET`, `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_APP_LOCALE`, `AUTOMATION_CRON_SECRET`.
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

## 6. Next steps (in order)
1. ~~Long-lived Meta System User token~~ — done in session 2; all WhatsApp tests pass.
2. ~~Hosting~~ — done in session 3 (VPS). Remaining ops items: ~~confirm KVM access, then disable SSH password login~~ (done); copy backups off-site periodically; remove or deactivate test data before real use.
3. Simplify and customize TH01 CRM (branding, Darija-first UI text, remove unused modules) without breaking WACRM features. Re-run `npm run typecheck` and `npm test` after each change.
4. Design a hybrid AI sales agent (Darija, Arabizi, French): rules and flows first, with AI fallback and human handoff. Not enabled until approved.

# Cloudflare Workers deployment (OpenNext) — tested 2026-12-13

These files deployed TH01 CRM to Cloudflare Workers as a test (worker since deleted).
They are kept here, outside the app root, so the normal `npm run dev` / `next build` is unaffected.

## Files
- `wrangler.jsonc` — worker name, `nodejs_compat`, static assets, 1-minute cron trigger.
- `open-next.config.ts` — default OpenNext Cloudflare config.
- `custom-worker.ts` — wraps the OpenNext worker and adds a `scheduled()` handler that calls
  `/api/automations/cron` and `/api/flows/cron` with the `x-cron-secret` header.

## To deploy again
1. Copy the three files to the repo root.
2. `npm i -D @opennextjs/cloudflare wrangler` (tested: wrangler 4.173.1, Next 16.4.6).
3. `npx opennextjs-cloudflare build`
4. `npx wrangler deploy`
5. Upload secrets (never commit them): `npx wrangler secret bulk <json-file>` with the keys from `.env.local`
   (Supabase URL/keys, ENCRYPTION_KEY, META_APP_SECRET, AUTOMATION_CRON_SECRET, NEXT_PUBLIC_*).
   `NEXT_PUBLIC_*` values are baked in at build time — set `NEXT_PUBLIC_SITE_URL` to the real URL before building.

## Test findings
- Bundle 17.4 MiB raw / 4.0 MiB gzip (limit 64 MiB on all plans).
- Measured CPU: webhook 3–6 ms, health 5–9 ms, login page 32–276 ms, cron run 27–221 ms.
  Workers Free caps CPU at 10 ms/request → pages and cron exceed it; Workers Paid ($5/mo) recommended.
- Cloud cron resumed delayed automation jobs correctly, but the WhatsApp send from Cloudflare failed with
  Meta `(#131005) Access denied` (same token worked from a PC). Unresolved — retest with a permanent
  System User token.
- The "send webhook" automation step uses undici raw sockets (`src/lib/webhooks/pinned-fetch.ts`) and is
  likely incompatible with Workers (untested).

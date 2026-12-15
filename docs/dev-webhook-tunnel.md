# Development webhook tunnel (Cloudflare named tunnel)

Lets Meta deliver the **test number's** webhooks to a development app running on a developer PC.
Used only for handset tests. Never for production, the commercial number or Garean.

`<DEV_HOOK_HOST>` below is a hostname on the team's own Cloudflare zone (free plan). The real value is kept
in the private project memory, not in this repository.

## What exists (one-time setup, already done on the owner's PC)
- Tunnel `th01-dev-hook` and one CNAME record `<DEV_HOOK_HOST>` pointing at it. No other DNS record was touched.
- Files in `%USERPROFILE%\.cloudflared\` (owner-only folder, **never commit, never copy**):
  `cert.pem` (account login), `<tunnel-id>.json` (tunnel secret), `th01-dev-hook.yml` (config).
- Config: only the webhook path is exposed, everything else answers 404.
  ```yaml
  tunnel: <tunnel-id>
  credentials-file: C:\Users\<you>\.cloudflared\<tunnel-id>.json
  ingress:
    - hostname: <DEV_HOOK_HOST>
      path: ^/api/whatsapp/webhook$
      service: http://127.0.0.1:3101
    - service: http_status:404
  ```
- The app keeps its own protections: webhook HMAC signature (`META_APP_SECRET`), verify token, and the
  recipient allowlist (`WHATSAPP_OUTBOUND_ALLOWED_RECIPIENTS`).

## Rule: stopped outside tests
The tunnel and the app run only during a test. After it: remove the override, stop the tunnel, stop the app.

## Run a test
1. App (production build, uses the dev `.env.local`), limited to the test handset:
   `WHATSAPP_OUTBOUND_ALLOWED_RECIPIENTS=<handset digits> npx next start -p 3101`
2. Tunnel: `cloudflared tunnel --no-autoupdate --config %USERPROFILE%\.cloudflared\th01-dev-hook.yml run th01-dev-hook`
3. Check through the real hostname (wait until the tunnel logs "Registered tunnel connection"):
   | Request | Expected |
   |---|---|
   | `GET /api/whatsapp/webhook` (no token) | 400 |
   | `GET` with a wrong `hub.verify_token` | 403 |
   | `POST` unsigned or wrongly signed | 401 |
   | any other path (`/`, `/login`, `/api/...`) | 404 |
4. Point the **test number** at it (phone-number-level override; the app-level callback is untouched):
   `POST /{phone_number_id}` with `webhook_configuration: { override_callback_uri: "https://<DEV_HOOK_HOST>/api/whatsapp/webhook", verify_token: <the dev config verify token> }`.
   Meta calls the URL once to verify, so the app and tunnel must already be running.
5. Run the handset steps.

## Restore after the test
1. Clear the override: same call with `override_callback_uri: ""`. Check `webhook_configuration` shows no phone override.
2. Stop `cloudflared`, then stop the app on port 3101.
3. Flows used in the test go back to `draft`; remove the test's orders and runs from the dev database.

## Remove completely
`cloudflared tunnel route dns` records are deleted in the Cloudflare dashboard (DNS, the single CNAME);
then `cloudflared tunnel delete th01-dev-hook` and delete `%USERPROFILE%\.cloudflared`.

## Notes
- Quick tunnels (`trycloudflare.com`) failed on the owner's network (Meta could not resolve them). The named tunnel is the supported method.
- This PC's DNS lookups to public resolvers time out; the tunnel still registers. Verify through the hostname with `curl`.
- Check `git status` before committing: nothing from `.cloudflared` belongs in the repository.

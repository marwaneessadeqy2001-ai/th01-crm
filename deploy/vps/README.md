# TH01 CRM on a VPS (Ubuntu 26.04, systemd + Caddy)

Production layout used since session 3. Identifiers (IP, domain, IDs) are intentionally **not** in this public repo.

| Path on the server | Purpose |
|---|---|
| `/opt/th01-crm/releases/<sha>` + `/opt/th01-crm/current` symlink | Code; runs `.next/standalone/server.js` as system user `th01crm` |
| `/etc/th01-crm/env` (root:th01crm, 640) | Secrets (same keys as `.env.local`, plus `NODE_ENV`, `PORT=3000`, `HOSTNAME=127.0.0.1`) |
| `th01-crm.service` | App, `Restart=always`, listens on 127.0.0.1:3000 only |
| `th01-crm-cron.timer` → `th01-cron.sh` | **The only scheduler**: calls both cron endpoints every minute from localhost |
| `th01-crm-backup.timer` → `th01-backup.mjs` | 02:30 UTC: all public tables (JSON lines) + storage buckets + config → `/var/backups/th01-crm` (7 daily, 4 weekly, root-only) |
| `th01-monitor.timer` → `th01-monitor.sh` | Every 5 min: health, services, memory, disk, cron result → `/var/log/th01-crm/{metrics.csv,alerts.log}` |
| `th01-status` | `sudo th01-status` quick summary |
| `Caddyfile` + `crm-domain.caddy` | HTTPS (Let's Encrypt), security headers, `/signup` → `/login`, cron paths 404 publicly |

Security: ufw (22 limited, 80, 443), fail2ban (sshd), unattended security upgrades, SSH key-only (`sshd-10-th01-hardening.conf`), `PermitRootLogin no`, 2 GB swap.
Public signup is also disabled in Supabase Auth (the real control; Caddy's redirect is cosmetic).

## Redeploy a new version
```bash
# on the PC
SHA=$(git rev-parse --short HEAD); git archive --format=tar.gz -o app-$SHA.tar.gz HEAD
scp app-$SHA.tar.gz <user>@<server>:/tmp/
# on the server
R=/opt/th01-crm/releases/$SHA
sudo -u th01crm mkdir -p $R && sudo tar -xzf /tmp/app-$SHA.tar.gz -C $R && sudo chown -R th01crm:th01crm $R
sudo -u th01crm bash -c "cd $R && set -a && . /etc/th01-crm/env && set +a && NODE_ENV=development npm ci --no-audit --no-fund && NODE_ENV=production npm run build && cp -r public .next/standalone/ && cp -r .next/static .next/standalone/.next/ && mkdir -p .next/standalone/.next/cache"
sudo ln -sfn $R /opt/th01-crm/current && sudo systemctl restart th01-crm
curl -s http://127.0.0.1:3000/api/health
# rollback: point `current` at the previous release and restart
```
`NEXT_PUBLIC_*` values are baked in at build time: rebuild after changing them.

## Restore from a backup
`sudo tar -xzf /var/backups/th01-crm/daily/<file>.tar.gz -C /tmp/restore` gives `tables/*.jsonl`, `storage/<bucket>/...`, `config/` and `summary.json`. Rows can be re-inserted through the Supabase REST API with the service key (insert parents before children). The backup lives on the VPS only; copy it off the server periodically (e.g. `scp` to the PC).

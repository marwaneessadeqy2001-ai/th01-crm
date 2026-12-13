#!/bin/bash
# The ONLY TH01 CRM automation scheduler. Called every minute by th01-crm-cron.timer.
set -u
. /etc/th01-crm/env
for ep in /api/automations/cron /api/flows/cron; do
  code=$(curl -sS -o /tmp/th01-cron.out -w '%{http_code}' -m 50 -H "x-cron-secret: ${AUTOMATION_CRON_SECRET}" "http://127.0.0.1:3000${ep}" 2>&1)
  [ "$code" = "200" ] || echo "cron ${ep} -> ${code}: $(head -c 300 /tmp/th01-cron.out)" >&2
done

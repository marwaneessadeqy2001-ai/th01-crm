#!/bin/bash
# TH01 CRM resource + health monitor (every 5 min). Metrics: /var/log/th01-crm/metrics.csv ; alerts: /var/log/th01-crm/alerts.log + journal
LOG=/var/log/th01-crm; mkdir -p $LOG
ts=$(date -u +%FT%TZ)
load=$(cut -d' ' -f1 /proc/loadavg)
mem_avail=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
swap_used=$(awk '/SwapTotal/{t=$2}/SwapFree/{f=$2}END{print int((t-f)/1024)}' /proc/meminfo)
disk=$(df --output=pcent / | tail -1 | tr -dc 0-9)
app=$(systemctl is-active th01-crm); caddy=$(systemctl is-active caddy)
app_rss=$(( $(systemctl show th01-crm -p MemoryCurrent --value) / 1048576 ))
health=$(curl -s -o /dev/null -w '%{http_code}' -m 10 http://127.0.0.1:3000/api/health)
cron_fail=$(systemctl show th01-crm-cron.service -p Result --value)
[ -f $LOG/metrics.csv ] || echo "time,load1,mem_avail_mb,swap_used_mb,disk_pct,app,caddy,app_rss_mb,health,cron_result" > $LOG/metrics.csv
echo "$ts,$load,$mem_avail,$swap_used,$disk,$app,$caddy,$app_rss,$health,$cron_fail" >> $LOG/metrics.csv
alert(){ echo "$ts ALERT $*" | tee -a $LOG/alerts.log | systemd-cat -t th01-monitor -p warning; }
[ "$app" = active ] || alert "th01-crm service $app"
[ "$caddy" = active ] || alert "caddy $caddy"
[ "$health" = 200 ] || alert "health endpoint HTTP $health"
[ "$disk" -lt 85 ] || alert "disk ${disk}%"
[ "$mem_avail" -gt 250 ] || alert "low memory ${mem_avail}MB available"
[ "$cron_fail" = success ] || alert "cron job result $cron_fail"
# keep metrics ~30 days (5-min samples)
tail -n 8700 $LOG/metrics.csv > $LOG/m.tmp && { head -1 $LOG/metrics.csv; tail -n +2 $LOG/m.tmp | grep -v '^time,'; } > $LOG/m2.tmp && mv $LOG/m2.tmp $LOG/metrics.csv; rm -f $LOG/m.tmp

#!/bin/sh
# Run on the server as root, from a folder holding coach.mjs, coach-analysis.mjs, candles.mjs, ipfx-coach.service and Caddyfile.
# Usage: sh install-coach.sh [all | user-id,user-id]   (who may open the coach; empty = nobody)
set -eu
install -d -o root -g root -m 755 /opt/ipfx-coach
for f in coach.mjs coach-analysis.mjs candles.mjs; do node --check "$f"; install -o root -g root -m 644 "$f" /opt/ipfx-coach/"$f"; done
printf 'COACH_ALLOW=%s\n' "${1:-}" > /etc/ipfx-coach.env; chmod 600 /etc/ipfx-coach.env
install -o root -g root -m 644 ipfx-coach.service /etc/systemd/system/ipfx-coach.service
systemctl daemon-reload
systemctl enable --quiet ipfx-coach
systemctl restart ipfx-coach
sleep 4
curl -fsS http://127.0.0.1:8081/coach/health; echo
if ! cmp -s Caddyfile /etc/caddy/Caddyfile; then
  caddy validate --adapter caddyfile --config Caddyfile >/dev/null 2>&1
  cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.before-coach"
  install -m 644 Caddyfile /etc/caddy/Caddyfile
  systemctl reload caddy
fi

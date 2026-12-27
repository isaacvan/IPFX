#!/bin/sh
# Run on the server, as root, from a folder that keeps the repository's layout:
#   hub/backtest/  hub/deploy/  research/strategy-engine/{stats,rules}.mjs  assets/js/ipfx-indicators.js
#   supabase/functions/_shared/mail-provider.mjs
# Sends nothing by itself: nothing is collected until the database migration is applied, and old requests always wait.
set -eu
install -d /opt/ipfx-backtest/hub/backtest /opt/ipfx-backtest/research/strategy-engine /opt/ipfx-backtest/assets/js /opt/ipfx-backtest/supabase/functions/_shared
install -m 644 hub/backtest/*.mjs hub/backtest/package.json /opt/ipfx-backtest/hub/backtest/
install -m 644 research/strategy-engine/stats.mjs research/strategy-engine/rules.mjs /opt/ipfx-backtest/research/strategy-engine/
install -m 644 assets/js/ipfx-indicators.js /opt/ipfx-backtest/assets/js/
install -m 644 supabase/functions/_shared/mail-provider.mjs /opt/ipfx-backtest/supabase/functions/_shared/
(cd /opt/ipfx-backtest/hub/backtest && npm install --omit=dev --no-audit --no-fund)
install -d -m 755 /var/lib/ipfx-backtest
chown -R ipfxhub:ipfxhub /var/lib/ipfx-backtest
install -m 644 hub/deploy/ipfx-backtest.service hub/deploy/ipfx-backtest-data.service hub/deploy/ipfx-backtest-data.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now ipfx-backtest-data.timer >/dev/null 2>&1
systemctl enable ipfx-backtest >/dev/null 2>&1
systemctl restart ipfx-backtest
if ! cmp -s hub/deploy/Caddyfile /etc/caddy/Caddyfile; then
  caddy validate --config hub/deploy/Caddyfile --adapter caddyfile >/dev/null
  cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.before-backtest
  install -m 644 hub/deploy/Caddyfile /etc/caddy/Caddyfile
  systemctl reload caddy
fi
sleep 2
systemctl is-active ipfx-backtest
curl -s http://127.0.0.1:8084/backtests/health; echo

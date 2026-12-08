#!/bin/sh
# Run on the server from a folder holding: campaign.mjs mail-provider.mjs email-suppression.mjs ipfx-mail.service Caddyfile
# Sends nothing. The Amazon SES keys are added to /etc/ipfx-mail.env by the owner afterwards.
set -eu
install -d /opt/ipfx-mail/hub /opt/ipfx-mail/supabase/functions/_shared
install -m 644 campaign.mjs /opt/ipfx-mail/hub/
install -m 700 set-keys.sh /opt/ipfx-mail/set-keys.sh
install -m 644 mail-provider.mjs email-suppression.mjs /opt/ipfx-mail/supabase/functions/_shared/
if [ ! -f /etc/ipfx-mail.env ]; then
  umask 077
  {
    echo "# Amazon SES keys: fill in these three, then run: sudo systemctl restart ipfx-mail"
    echo "AWS_ACCESS_KEY_ID="
    echo "AWS_SECRET_ACCESS_KEY="
    echo "AWS_REGION="
    echo "EMAIL_PROVIDER=ses"
    echo "CAMPAIGN_UNSUB_SECRET=$(openssl rand -hex 32)"
  } > /etc/ipfx-mail.env
fi
install -m 644 ipfx-mail.service /etc/systemd/system/ipfx-mail.service
systemctl daemon-reload
systemctl enable ipfx-mail >/dev/null 2>&1
systemctl restart ipfx-mail
if ! cmp -s Caddyfile /etc/caddy/Caddyfile; then
  caddy validate --config Caddyfile --adapter caddyfile >/dev/null
  cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.before-mail
  install -m 644 Caddyfile /etc/caddy/Caddyfile
  systemctl reload caddy
fi
sleep 2
systemctl is-active ipfx-mail

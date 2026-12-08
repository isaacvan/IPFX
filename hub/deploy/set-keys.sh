#!/bin/sh
# Run by the owner: sudo sh /opt/ipfx-mail/set-keys.sh
# Asks for the two Amazon values, saves them (readable by root only), and checks Amazon accepts them. Sends nothing.
set -eu
F=/etc/ipfx-mail.env
trap 'stty echo 2>/dev/null || true' EXIT INT TERM
printf '\nPaste the Access key ID (starts AKIA), then press Enter: '
read -r id
printf 'Paste the Secret access key, then press Enter (nothing will show): '
stty -echo; read -r secret; stty echo; echo
id=$(printf %s "$id" | tr -d '[:space:]')
secret=$(printf %s "$secret" | tr -d '[:space:]')
printf %s "$id" | grep -Eq '^AKIA[A-Z0-9]{16}$' || { echo "That does not look like an Access key ID. Nothing was saved."; exit 1; }
[ "${#secret}" -eq 40 ] || { echo "The secret should be 40 characters. Nothing was saved."; exit 1; }
umask 077
tmp=$(mktemp /etc/ipfx-mail.env.XXXXXX)
grep -v -E '^(AWS_|SES_CONFIGURATION_SET=|# Amazon)' "$F" > "$tmp" || true
{
  printf 'AWS_ACCESS_KEY_ID=%s\n' "$id"
  printf 'AWS_SECRET_ACCESS_KEY=%s\n' "$secret"
  printf 'AWS_REGION=eu-west-2\n'
  printf 'SES_CONFIGURATION_SET=ipfx-events\n'
} >> "$tmp"
mv "$tmp" "$F"
systemctl restart ipfx-mail
set -a; . "$F"; set +a
/usr/local/bin/node /opt/ipfx-mail/hub/campaign.mjs check

#!/bin/sh
# Runs inside the caddy container: picks the certificate, then keeps up with renewals.
if [ -z "$CERT_DIR" ]; then
  export SITE_TLS="internal"
  exec caddy run --config /etc/caddy/Caddyfile
fi
export SITE_TLS="/certs/fullchain.pem /certs/privkey.pem"

# Caddy reads certificate files once. When they change, load them again. If that fails
# (say, only one file has been replaced so far), the old certificate stays and it tries again.
sum() { cat /certs/fullchain.pem /certs/privkey.pem 2>/dev/null | sha256sum; }
seen=$(sum)
while sleep "${CERT_CHECK_SECONDS:-3600}"; do
  now=$(sum)
  if [ "$now" != "$seen" ] && caddy reload --config /etc/caddy/Caddyfile --force; then
    seen=$now
    echo "Loaded the renewed certificate"
  fi
done &

exec caddy run --config /etc/caddy/Caddyfile

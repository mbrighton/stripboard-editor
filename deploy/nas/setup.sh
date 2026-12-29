#!/bin/sh
# First run, or to change the address or certificate:
#   sh setup.sh <address> [--certs-from <container or folder>] [--port <port>]
# Later runs, to pick up new images:
#   sh setup.sh
#
# --certs-from uses a certificate this NAS already has (fullchain.pem and privkey.pem).
# Give the folder, or the name of the acme.sh container that has it as /certs.
# Without it the NAS makes its own certificate, which each computer must trust.
set -e
cd "$(dirname "$0")"

fail() { echo "$*" >&2; exit 1; }
# One value from the current .env
old() { [ ! -f .env ] || sed -n "s/^$1=//p" .env | tail -n 1; }

# QNAP keeps docker inside the Container Station package, not always on the PATH
if ! command -v docker >/dev/null 2>&1 && command -v getcfg >/dev/null 2>&1; then
  cs=$(getcfg container-station Install_Path -f /etc/config/qpkg.conf)
  PATH="$PATH:$cs/bin:$cs/usr/bin"
fi
command -v docker >/dev/null 2>&1 || fail "docker not found. Install Container Station first."

host=""
certs=""
port=$(old SITE_PORT)
port="${port:-16443}"
while [ $# -gt 0 ]; do
  case "$1" in
    --certs-from) [ -n "$2" ] || fail "--certs-from needs a container or folder"; certs="$2"; shift 2 ;;
    --port) [ -n "$2" ] || fail "--port needs a number"; port="$2"; shift 2 ;;
    -*) fail "Unknown option: $1" ;;
    *) host="$1"; shift ;;
  esac
done

if [ -n "$host" ]; then
  dir=""
  if [ -n "$certs" ]; then
    case "$certs" in
      /*) dir="$certs" ;;
      *) # Reads only the folder: the rest of the container's settings can hold secrets
         dir=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/certs"}}{{.Source}}{{end}}{{end}}' "$certs" 2>/dev/null) || dir=""
         [ -n "$dir" ] || fail "No container \"$certs\" with a /certs folder. Containers here: $(docker ps -a --format '{{.Names}}' | tr '\n' ' ')" ;;
    esac
    for f in fullchain.pem privkey.pem; do
      [ -f "$dir/$f" ] || fail "$dir/$f not found (run this with sudo?)"
    done
    if command -v openssl >/dev/null 2>&1; then
      openssl x509 -in "$dir/fullchain.pem" -noout -checkhost "$host" 2>/dev/null | grep -q "does NOT match" &&
        fail "The certificate in $dir is not for $host"
    fi
    echo "Using the certificate in $dir"
  fi

  # A new address keeps the secret key, and any lines added by hand
  key=$(old DJANGO_SECRET_KEY)
  # QNAP has no od
  [ -n "$key" ] || key=$(LC_ALL=C tr -dc 'a-zA-Z0-9' < /dev/urandom | head -c 64)
  [ "${#key}" -ge 50 ] || fail "Could not make a secret key"
  managed='^(SITE_HOST|SITE_PORT|CERT_DIR|DJANGO_SECRET_KEY|DJANGO_DEBUG|DJANGO_ALLOWED_HOSTS|CORS_ALLOWED_ORIGINS|SESSION_COOKIE_SECURE|SQLITE_DB_PATH)='
  extra=$([ ! -f .env ] || grep -vE "$managed" .env || true)
  umask 077
  cat > .env.new <<EOF
SITE_HOST=$host
SITE_PORT=$port
CERT_DIR=$dir
DJANGO_SECRET_KEY=$key
DJANGO_DEBUG=False
DJANGO_ALLOWED_HOSTS=$host,django
CORS_ALLOWED_ORIGINS=https://$host:$port
SESSION_COOKIE_SECURE=true
SQLITE_DB_PATH=/data/db.sqlite3
$extra
EOF
  mv .env.new .env
  umask 022
  echo "Wrote .env"
elif [ ! -f .env ]; then
  fail "Usage: sh setup.sh <address> [--certs-from <container or folder>] [--port <port>]"
elif [ -n "$certs" ]; then
  fail "Give the address the certificate is for as well: sh setup.sh <address> --certs-from $certs"
fi

mkdir -p data caddy-data no-certs

# Ready-made images, if they were copied here. Without them compose builds from the source.
for f in images/*.tar; do
  [ -f "$f" ] || continue
  echo "Loading $f, this can take a minute..."
  docker load -i "$f"
done
docker compose up -d --force-recreate

url="https://$(old SITE_HOST):$(old SITE_PORT)"
if [ -n "$(old CERT_DIR)" ]; then
  rm -f stripboard-root.crt
  echo "Running at $url"
  exit 0
fi

root=caddy-data/caddy/pki/authorities/local/root.crt
for _ in $(seq 1 60); do [ -f "$root" ] && break; sleep 1; done
[ -f "$root" ] || fail "No certificate yet. Check: docker compose logs caddy"
cp "$root" stripboard-root.crt
chmod 644 stripboard-root.crt
echo "Running at $url"
echo "Trust stripboard-root.crt on each computer that will use it (see README.md)."

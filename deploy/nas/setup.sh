#!/bin/sh
# First run:  sh setup.sh <nas-name>.local [port]
# Later runs: sh setup.sh        (keeps .env, picks up new images)
set -e
cd "$(dirname "$0")"

# QNAP keeps docker inside the Container Station package, not always on the PATH
if ! command -v docker >/dev/null 2>&1 && command -v getcfg >/dev/null 2>&1; then
  cs=$(getcfg container-station Install_Path -f /etc/config/qpkg.conf)
  PATH="$PATH:$cs/bin:$cs/usr/bin"
fi
command -v docker >/dev/null 2>&1 || { echo "docker not found. Install Container Station first."; exit 1; }

if [ ! -f .env ]; then
  host="$1"
  port="${2:-16443}"
  [ -n "$host" ] || { echo "Usage: sh setup.sh <nas-name>.local [port]"; exit 1; }
  key=$(head -c 48 /dev/urandom | od -An -tx1 | tr -d ' \n')
  umask 077
  cat > .env <<EOF
SITE_HOST=$host
SITE_PORT=$port
DJANGO_SECRET_KEY=$key
DJANGO_DEBUG=False
DJANGO_ALLOWED_HOSTS=$host,django
CORS_ALLOWED_ORIGINS=https://$host:$port
SESSION_COOKIE_SECURE=true
SQLITE_DB_PATH=/data/db.sqlite3
EOF
  umask 022
  echo "Wrote .env"
elif [ -n "$1" ]; then
  echo "Keeping the existing .env. Delete it first to change the address (everyone is then logged out)."
fi

mkdir -p data caddy-data

# Ready-made images, if they were copied here. Without them compose builds from the source.
if [ -f images.tar.gz ]; then
  echo "Loading the images, this can take a few minutes..."
  docker load -i images.tar.gz
fi
docker compose up -d

root=caddy-data/caddy/pki/authorities/local/root.crt
for _ in $(seq 1 60); do [ -f "$root" ] && break; sleep 1; done
[ -f "$root" ] || { echo "No certificate yet. Check: docker compose logs caddy"; exit 1; }
cp "$root" stripboard-root.crt
chmod 644 stripboard-root.crt

. ./.env
echo "Running at https://$SITE_HOST:$SITE_PORT"
echo "Trust stripboard-root.crt on each computer that will use it (see README.md)."

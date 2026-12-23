#!/usr/bin/env bash
# Local development: first-run setup (skipped when already done), then the
# backend on :8000 and the frontend on :3000 together. Ctrl-C stops both.
#
#   ./dev.sh            set up if needed, run both, open the site in Chrome
#   ./dev.sh --no-open  the same without opening a browser
#   ./dev.sh setup      set up only
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
URL="http://localhost:3000"
BACK="$ROOT/src/backend"
FRONT="$ROOT/src/frontend"

setup() {
  # Backend: venv, packages, env file, database, cache table
  if [ ! -d "$BACK/venv" ]; then
    echo "==> Creating the backend venv"
    python3 -m venv "$BACK/venv"
  fi
  if [ ! -f "$BACK/venv/.requirements-installed" ] || [ "$BACK/requirements.txt" -nt "$BACK/venv/.requirements-installed" ]; then
    echo "==> Installing backend packages"
    "$BACK/venv/bin/pip" install -q -r "$BACK/requirements.txt"
    touch "$BACK/venv/.requirements-installed"
  fi
  [ -f "$BACK/.env" ] || { echo "==> Creating backend/.env from .env.example"; cp "$BACK/.env.example" "$BACK/.env"; }
  echo "==> Migrating the database"
  (cd "$BACK" && ./venv/bin/python manage.py migrate --noinput >/dev/null && ./venv/bin/python manage.py createcachetable 2>/dev/null || true)

  # Frontend: env file and packages
  [ -f "$FRONT/.env.local" ] || { echo "==> Creating frontend/.env.local from .env.example"; cp "$FRONT/.env.example" "$FRONT/.env.local"; }
  if [ ! -d "$FRONT/node_modules" ] || [ "$FRONT/package-lock.json" -nt "$FRONT/node_modules" ]; then
    echo "==> Installing frontend packages"
    (cd "$FRONT" && npm ci --silent)
    touch "$FRONT/node_modules"
  fi
}

setup
[ "${1:-}" = "setup" ] && { echo "Setup done."; exit 0; }

# Localhost only; the API is not meant to be reachable from the network
echo "==> Backend  http://127.0.0.1:8000/api/"
echo "==> Frontend $URL   (Ctrl-C stops both)"
(cd "$BACK" && exec ./venv/bin/python manage.py runserver 127.0.0.1:8000) &
BACK_PID=$!
(cd "$FRONT" && NEXT_PUBLIC_AGENT=1 exec npm run dev) &
FRONT_PID=$!

# Open Chrome once the frontend answers (the first compile can take a while)
if [ "${1:-}" != "--no-open" ]; then
  (
    for _ in $(seq 1 120); do
      if curl -s -o /dev/null "$URL"; then
        if [ "$(uname)" = "Darwin" ]; then open -a "Google Chrome" "$URL" || open "$URL"
        else (google-chrome "$URL" || chromium "$URL" || xdg-open "$URL") >/dev/null 2>&1 || true
        fi
        exit 0
      fi
      sleep 1
    done
  ) &
fi

trap 'kill "$BACK_PID" "$FRONT_PID" 2>/dev/null || true' INT TERM EXIT
# Stop when either server dies, so a crash is not left half running
wait -n "$BACK_PID" "$FRONT_PID" 2>/dev/null || wait "$BACK_PID" "$FRONT_PID"

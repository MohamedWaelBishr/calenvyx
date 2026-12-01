#!/usr/bin/env bash
# Headless screenshot of the frontend (mock backend) for visual QA.
# Usage: scripts/shot.sh "<query string without ?>" <out.png> [port]
#   needs a running dev server:  pnpm vite --port <port> --strictPort   (default port 1420)
# Example: scripts/shot.sh "view=week&date=2026-12-01" /tmp/week.png 5174
set -euo pipefail
Q="${1:-}"; OUT="${2:?out.png}"; PORT="${3:-1420}"
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
PROFILE="$(mktemp -d)"
"$CHROME" --headless=new --disable-gpu --hide-scrollbars --no-first-run --no-default-browser-check \
  --user-data-dir="$PROFILE" --force-device-scale-factor=1 --window-size=1440,900 \
  --virtual-time-budget=6000 --screenshot="$OUT" "http://localhost:${PORT}/?${Q}" >/dev/null 2>&1
rm -rf "$PROFILE"
echo "$OUT"

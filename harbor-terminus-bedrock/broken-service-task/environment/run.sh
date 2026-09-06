#!/usr/bin/env bash
# Start (or restart) widget-api. Safe to call repeatedly: kills any existing
# instance first so it never collides on the listen port.
set -euo pipefail
pkill -x widget-api 2>/dev/null || true
sleep 0.3
exec /app/widget-api

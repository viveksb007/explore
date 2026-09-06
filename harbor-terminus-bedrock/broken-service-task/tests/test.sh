#!/usr/bin/env bash
# Verifier: rebuild (in case the fix was in Go source), start widget-api fresh,
# and require GET /health -> 200 {"status":"ok"}. Writes reward to
# /logs/verifier/reward.txt (1 = pass, 0 = fail).
set -u
mkdir -p /logs/verifier

# Rebuild so a source-level fix is honored; harmless if only config changed.
( cd /app && GOTOOLCHAIN=local GOPROXY=off go build -o /app/widget-api . ) \
  > /logs/verifier/build.log 2>&1 || echo "go build failed (see build.log)"

# Grade the persisted state, not whatever the agent left running.
pkill -x widget-api 2>/dev/null || true
sleep 1
nohup /app/widget-api > /logs/verifier/server.log 2>&1 &

ok=0
for _ in $(seq 1 30); do
  code=$(curl -s -o /tmp/health.json -w '%{http_code}' http://localhost:8080/health 2>/dev/null || true)
  if [ "$code" = "200" ] && grep -q '"status":"ok"' /tmp/health.json; then
    ok=1
    break
  fi
  sleep 0.5
done

pkill -x widget-api 2>/dev/null || true
echo -n "$ok" > /logs/verifier/reward.txt
echo "reward=$ok"
[ "$ok" = "1" ]

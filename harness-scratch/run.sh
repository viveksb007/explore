#!/usr/bin/env bash
# Run the agent in a container whose only view of the host is this directory (mounted at /work).
set -euo pipefail
cd "$(dirname "$0")"
[ -f .env ] || { echo "missing .env (put ANTHROPIC_API_KEY=sk-ant-... in it)"; exit 1; }
docker build -q -t harness-scratch . >/dev/null
exec docker run --rm -it \
  --env-file .env \
  -v "$PWD":/work -w /work \
  --user "$(id -u):$(id -g)" -e HOME=/tmp \
  --read-only --tmpfs /tmp \
  --cap-drop ALL --security-opt no-new-privileges \
  --memory 1g --cpus 1 --pids-limit 256 \
  harness-scratch

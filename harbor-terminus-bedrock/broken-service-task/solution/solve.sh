#!/usr/bin/env bash
# Oracle solution.
# Root cause: config.json sets data_dir=/var/lib/widget, but the required data
# file ships at /app/data/schema.sql. Point the config at the real path.
set -euo pipefail
sed -i 's#"data_dir": *"[^"]*"#"data_dir": "/app/data"#' /app/config.json
echo "fixed /app/config.json:"
cat /app/config.json

#!/usr/bin/env bash
# Run the broken-service-task against every model in models.txt, k attempts each.
# Usage: ./run.sh [k]   (k defaults to 3)
set -euo pipefail
export AWS_REGION="${AWS_REGION:-us-west-2}" AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-us-west-2}"
export PATH="$HOME/.local/bin:$PATH"

here="$(cd "$(dirname "$0")" && pwd)"
topic="$(cd "$here/.." && pwd)"      # dataset dir; harbor scans its children for tasks
k="${1:-3}"
jobs="$here/jobs"

mapfile -t models < <(grep -vE '^\s*#|^\s*$' "$here/models.txt")
margs=(); for m in "${models[@]}"; do margs+=(-m "$m"); done

echo "Running ${#models[@]} models x k=$k (=$(( ${#models[@]} * k )) trials) against broken-service-task"
harbor run -p "$topic" -a terminus-2 "${margs[@]}" -k "$k" -y -q -o "$jobs"
echo "Done. Report with: $here/report.py $jobs"

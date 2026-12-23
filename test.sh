#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v bats >/dev/null 2>&1; then
  echo "bats is required but not installed." >&2
  exit 1
fi

bats "$script_dir/.test/"

python3 "$script_dir/.test/reel-import_test.py"

python3 "$script_dir/.test/whiteboard-sync_test.py"
python3 "$script_dir/.test/whiteboard-server_test.py"
python3 "$script_dir/.test/urlfetch-stats_test.py"

#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v bats >/dev/null 2>&1; then
  echo "bats is required but not installed." >&2
  exit 1
fi

bats "$script_dir/.test/"

python3 "$script_dir/.test/reel-import_test.py"

node --test "$script_dir/.test/whiteboard-shadow_test.mjs" "$script_dir/.test/whiteboard-durable-writer_test.mjs" "$script_dir/.test/whiteboard-unified-migration_test.mjs" "$script_dir/.test/whiteboard-production-cutover_test.mjs" "$script_dir/.test/whiteboard-chunked-bootstrap_test.mjs" "$script_dir/.test/whiteboard-cutover-rehearsal_test.mjs" "$script_dir/.test/whiteboard-transport-contract_test.mjs" "$script_dir/.test/whiteboard-production-witness_test.mjs" "$script_dir/.test/whiteboard-witnessed-writer_test.mjs" "$script_dir/.test/whiteboard-durable-witness-authority_test.mjs" "$script_dir/.test/whiteboard-unified-server_test.mjs"
node --test "$script_dir/.test/whiteboard-server_test.mjs"
node --test "$script_dir/.test/ze-group-ledger_test.mjs" "$script_dir/.test/ze-group-migrate_test.mjs" "$script_dir/.test/ze-group-service_test.mjs" "$script_dir/.test/ze-group-real-check_test.mjs" "$script_dir/.test/ze-group-prod04_test.mjs" "$script_dir/.test/ze-group-staging-f_test.mjs"
python3 "$script_dir/.test/whiteboard-server_test.py"
python3 "$script_dir/.test/whiteboard-unified-server_test.py"
python3 "$script_dir/.test/urlfetch-stats_test.py"

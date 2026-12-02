#!/usr/bin/env bash
set -euo pipefail

# Usage:
#   cat input.json | ./mf-history-to-csv.sh
#   cat input.json | ./mf-history-to-csv.sh outdir
#
# Input: bs-history.js output (a bare JSON array, one object per row)
#   [{ "date": "2024-08-01", "total": 1500, "deposit": 1000, ... }]
#
# Output:
#   ./bs-history.csv  (date + one column per key, newest first)

OUTDIR="${1:-.}"
mkdir -p "$OUTDIR"

TMP="$(mktemp)"
cat > "$TMP"

jq -r '
  (["date", "total", "deposit", "stock", "fund", "crypto", "pension", "point"]) as $preferred
  | ((([.[] | keys_unsorted] | add // [] | unique) as $all
      | ($preferred + ($all - $preferred))) as $cols
  | ($cols | @csv),
    (.[] | [.[$cols[]]] | @csv)
' "$TMP" > "$OUTDIR/bs-history.csv"

rm -f "$TMP"

echo "CSV generated in: $OUTDIR"
echo " - $OUTDIR/bs-history.csv"

#!/usr/bin/env bash
set -euo pipefail

# Usage:
#   cat input.json | ./mf-history-to-csv.sh
#   cat input.json | ./mf-history-to-csv.sh outdir
#
# Input: bs-history.js output
#   { headers: ["日付", "合計", ...],
#     history: [{ date_text, total_yen, values: { "合計": 123, ... } }] }
#
# Output:
#   ./bs-history.csv  (date + one column per amount header, newest first)

OUTDIR="${1:-.}"
mkdir -p "$OUTDIR"

TMP="$(mktemp)"
cat > "$TMP"

jq -r '
  ((.headers // []) - ["日付"]) as $cols
  | (["date"] + $cols | @csv),
    ((.history // [])[] | [.date_text] + [.values[$cols[]]] | @csv)
' "$TMP" > "$OUTDIR/bs-history.csv"

rm -f "$TMP"

echo "CSV generated in: $OUTDIR"
echo " - $OUTDIR/bs-history.csv"

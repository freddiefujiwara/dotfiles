#!/usr/bin/env bats

setup() {
  ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"
  SCRIPT="$ROOT/.bin/mf-history-to-csv.sh"
  FIXTURE="$BATS_TEST_DIRNAME/mf-history-to-csv_test.json"

  command -v jq >/dev/null 2>&1 || skip "jq is required"

  if [[ ! -f "$SCRIPT" ]]; then
    skip "missing script: $SCRIPT"
  fi

  if [[ ! -x "$SCRIPT" ]]; then
    chmod +x "$SCRIPT" 2>/dev/null || true
  fi

  TMP_OUTPUT_DIR="$(mktemp -d)"
}

@test "works when reading JSON from stdin" {
  run bash -c "cat '$FIXTURE' | bash '$SCRIPT' '$TMP_OUTPUT_DIR'"
  [ "$status" -eq 0 ]
  [ -f "$TMP_OUTPUT_DIR/bs-history.csv" ]
}

@test "bs-history.csv always uses the standard column set" {
  run bash "$SCRIPT" "$TMP_OUTPUT_DIR" < "$FIXTURE"
  [ "$status" -eq 0 ]
  local history_csv="$TMP_OUTPUT_DIR/bs-history.csv"

  run head -n 1 "$history_csv"
  [ "$output" = '"date","total","deposit","stock","fund","crypto","pension","point"' ]
}

@test "bs-history.csv rows carry the numeric values in header order" {
  run bash "$SCRIPT" "$TMP_OUTPUT_DIR" < "$FIXTURE"
  [ "$status" -eq 0 ]
  local history_csv="$TMP_OUTPUT_DIR/bs-history.csv"

  run sed -n '2p' "$history_csv"
  [ "$output" = '"2024-08-01",1500,1000,500,,,,' ]

  run sed -n '3p' "$history_csv"
  [ "$output" = '"2024-07-31",1200,900,300,,,,' ]
}

@test "bs-history.csv renders missing amounts as empty fields" {
  run bash "$SCRIPT" "$TMP_OUTPUT_DIR" < "$FIXTURE"
  [ "$status" -eq 0 ]
  local history_csv="$TMP_OUTPUT_DIR/bs-history.csv"

  run sed -n '4p' "$history_csv"
  [ "$output" = '"2024-06-30",,800,,,,,' ]
}

@test "empty history produces only the standard header row" {
  run bash -c "echo '[]' | bash '$SCRIPT' '$TMP_OUTPUT_DIR'"
  [ "$status" -eq 0 ]
  local history_csv="$TMP_OUTPUT_DIR/bs-history.csv"

  run cat "$history_csv"
  [ "$output" = '"date","total","deposit","stock","fund","crypto","pension","point"' ]
}

teardown() {
  rm -rf "$TMP_OUTPUT_DIR"
}

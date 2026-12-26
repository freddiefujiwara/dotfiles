#!/usr/bin/env bats
setup() {
  TEST_DIR=$(mktemp -d)
  ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"
  mkdir -p "$TEST_DIR/bin" "$TEST_DIR/home/.local"
  cat > "$TEST_DIR/bin/curl" <<'EOF'
#!/bin/sh
exit 0
EOF
  cat > "$TEST_DIR/bin/faceboard" <<'EOF'
#!/bin/sh
echo started
EOF
  chmod +x "$TEST_DIR/bin/curl" "$TEST_DIR/bin/faceboard"
  export HOME="$TEST_DIR/home"
  export PATH="$TEST_DIR/bin:$PATH"
}
teardown() { rm -rf "$TEST_DIR"; }
@test "faceboard-serve exits when already running" {
  run sh "$ROOT/.bin/faceboard-serve.sh"
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}
@test "faceboard-serve starts when not running" {
  cat > "$TEST_DIR/bin/curl" <<'EOF'
#!/bin/sh
exit 1
EOF
  chmod +x "$TEST_DIR/bin/curl"
  run sh "$ROOT/.bin/faceboard-serve.sh"
  [ "$status" -eq 0 ]
  grep -q started "$HOME/.local/faceboard.log"
}

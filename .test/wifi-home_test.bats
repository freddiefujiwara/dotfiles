#!/usr/bin/env bats
setup() {
  TEST_DIR=$(mktemp -d)
  ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"
  mkdir -p "$TEST_DIR/bin" "$TEST_DIR/home/.config"
  echo dummy-password > "$TEST_DIR/home/.config/wifi-home.password"
  cat > "$TEST_DIR/bin/nmcli" <<'EOF'
#!/bin/sh
echo "$@"
EOF
  chmod +x "$TEST_DIR/bin/nmcli"
  export PATH="$TEST_DIR/bin:$PATH"
  export HOME="$TEST_DIR/home"
}
teardown() { rm -rf "$TEST_DIR"; }
@test "wifi-home lists and connects with local password" {
  run sh "$ROOT/.bin/wifi-home.sh"
  [ "$status" -eq 0 ]
  [[ "$output" == *"dev wifi list"* ]]
  [[ "$output" == *"dev wifi connect wifi.ze.gs password dummy-password"* ]]
}

#!/usr/bin/env bats
setup() {
  TEST_DIR=$(mktemp -d)
  ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"
  mkdir -p "$TEST_DIR/bin" "$TEST_DIR/home/.config"
  echo dummy-password > "$TEST_DIR/home/.config/wifi-iphone-tethering.password"
  cat > "$TEST_DIR/bin/nmcli" <<'EOF'
#!/bin/sh
echo "$@"
EOF
  chmod +x "$TEST_DIR/bin/nmcli"
  export PATH="$TEST_DIR/bin:$PATH"
  export HOME="$TEST_DIR/home"
}
teardown() { rm -rf "$TEST_DIR"; }
@test "wifi-iphone-tethering lists and connects with local password" {
  run sh "$ROOT/.bin/wifi-iphone-tethering.sh"
  [ "$status" -eq 0 ]
  [[ "$output" == *"dev wifi list"* ]]
  [[ "$output" == *"dev wifi connect iphone17promax.ze.gs password dummy-password"* ]]
}

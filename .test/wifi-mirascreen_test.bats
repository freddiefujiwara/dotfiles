#!/usr/bin/env bats
setup() {
  TEST_DIR=$(mktemp -d)
  ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"
  mkdir -p "$TEST_DIR/bin" "$TEST_DIR/home/.config/mirascreen"
  printf 'SSID="dummy-ssid"\nPASSWORD="dummy-password"\n' > "$TEST_DIR/home/.config/mirascreen/config"
  cat > "$TEST_DIR/bin/nmcli" <<'EOF'
#!/bin/sh
echo "$@"
EOF
  chmod +x "$TEST_DIR/bin/nmcli"
  export HOME="$TEST_DIR/home"
  export XDG_CONFIG_HOME="$TEST_DIR/home/.config"
  export PATH="$TEST_DIR/bin:$PATH"
}
teardown() { rm -rf "$TEST_DIR"; }
@test "wifi-mirascreen connects with config credentials" {
  run sh "$ROOT/.bin/wifi-mirascreen.sh"
  [ "$status" -eq 0 ]
  [[ "$output" == *"dev wifi list"* ]]
  [[ "$output" == *"dev wifi connect dummy-ssid password dummy-password"* ]]
}
@test "wifi-mirascreen fails without config" {
  rm "$HOME/.config/mirascreen/config"
  run sh "$ROOT/.bin/wifi-mirascreen.sh"
  [ "$status" -ne 0 ]
}

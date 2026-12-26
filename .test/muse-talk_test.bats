#!/usr/bin/env bats
setup() {
  TEST_DIR=$(mktemp -d)
  ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"
  mkdir -p "$TEST_DIR/home/.config" "$TEST_DIR/home/muse-gadget-sdk/linux/.venv-wakeword/bin"
  echo dummy-vm > "$TEST_DIR/home/.config/muse-vm-id"
  cat > "$TEST_DIR/home/muse-gadget-sdk/linux/.venv-wakeword/bin/musegadget" <<'EOF'
#!/bin/sh
echo "$@"
EOF
  chmod +x "$TEST_DIR/home/muse-gadget-sdk/linux/.venv-wakeword/bin/musegadget"
  export HOME="$TEST_DIR/home"
}
teardown() { rm -rf "$TEST_DIR"; }
@test "muse-talk wake uses wake word" {
  run sh "$ROOT/.bin/muse-talk.sh" wake
  [ "$status" -eq 0 ]
  [[ "$output" == *"--wake-word"* ]]
}
@test "muse-talk now starts immediately" {
  run sh "$ROOT/.bin/muse-talk.sh" now
  [ "$status" -eq 0 ]
  [[ "$output" == *"--no-wake-word"* ]]
}

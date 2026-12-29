#!/usr/bin/env bats

setup() {
  export ROOT
  ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"
}

@test "edge-tts smoke test uses the mise Python bin" {
  grep -F 'for tool in yt-dlp certbot catt gtts-cli edge-tts; do' "$ROOT/.bin/pip-auto-update"
  ! grep -F '~/.local/bin/edge-tts' "$ROOT/.bin/pip-auto-update"
  ! grep -F 'pip install --user' "$ROOT/.bin/pip-auto-update"
  grep -F '"$HOME/.local/bin/mise" reshim' "$ROOT/.bin/pip-auto-update"
}

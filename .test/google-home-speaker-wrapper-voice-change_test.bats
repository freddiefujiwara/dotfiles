#!/usr/bin/env bats

setup() {
  export TEST_DIR
  TEST_DIR=$(mktemp -d)
  export ROOT
  ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"
  export HOME="$TEST_DIR"
  export SPEAKER_VOICE_JSON="$TEST_DIR/speaker-voice.json"
}

teardown() {
  rm -rf "$TEST_DIR"
}

@test "edge argument writes edge mode" {
  run "$ROOT/.bin/google-home-speaker-wrapper-change-voice" edge
  [ "$status" -eq 0 ]
  [ "$(cat "$HOME/.config/speaker-voice")" = "edge" ]
}

@test "gtts argument writes gtts mode" {
  run "$ROOT/.bin/google-home-speaker-wrapper-change-voice" gtts
  [ "$status" -eq 0 ]
  [ "$(cat "$HOME/.config/speaker-voice")" = "gtts" ]
}

@test "openai argument writes openai mode" {
  run "$ROOT/.bin/google-home-speaker-wrapper-change-voice" openai
  [ "$status" -eq 0 ]
  [ "$(cat "$HOME/.config/speaker-voice")" = "openai" ]
}

@test "no argument is an error" {
  run "$ROOT/.bin/google-home-speaker-wrapper-change-voice"
  [ "$status" -eq 1 ]
  [[ "$output" == *"Usage"* ]]
}

@test "unknown argument is an error" {
  run "$ROOT/.bin/google-home-speaker-wrapper-change-voice" bogus
  [ "$status" -eq 1 ]
  [[ "$output" == *"Usage"* ]]
}

@test "mode is published as JSON for the control page" {
  run "$ROOT/.bin/google-home-speaker-wrapper-change-voice" edge
  [ "$status" -eq 0 ]
  [ "$(cat "$SPEAKER_VOICE_JSON")" = '{"voice":"edge"}' ]
}

#!/usr/bin/env bats
# Tests for the `slack-duet-check` checker.
#
# The real `claude` CLI is replaced by a mock on PATH that records its
# arguments and prints a canned reply (FAKE_CLAUDE_OUTPUT / _EXIT).
# HOME points at $BATS_TEST_TMPDIR, so config, state and logs are isolated.
# Channel IDs here are dummies, never the real one.

setup() {
  ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"
  SCRIPT="$ROOT/.bin/slack-duet-check"
  export HOME="$BATS_TEST_TMPDIR/home"
  mkdir -p "$HOME/.local/state/slack-duet-check" "$BATS_TEST_TMPDIR/bin"
  STATE_DIR="$HOME/.local/state/slack-duet-check"
  export SLACK_DUET_CHANNEL_ID="C0000000000"
  export FAKE_CLAUDE_CALLS="$BATS_TEST_TMPDIR/claude.calls"
  export FAKE_CLAUDE_ARGS="$BATS_TEST_TMPDIR/claude.args"
  export FAKE_CLAUDE_OUTPUT="処理した依頼: 0件
LAST_TS=100.000001"
  export FAKE_CLAUDE_EXIT=0

  cat > "$BATS_TEST_TMPDIR/bin/claude" <<'MOCK'
#!/usr/bin/env bash
echo x >> "$FAKE_CLAUDE_CALLS"
printf '%s\n' "$@" > "$FAKE_CLAUDE_ARGS"
printf '%s\n' "$FAKE_CLAUDE_OUTPUT"
exit "$FAKE_CLAUDE_EXIT"
MOCK
  chmod +x "$BATS_TEST_TMPDIR/bin/claude"
  export PATH="$BATS_TEST_TMPDIR/bin:$PATH"
}

@test "no unreplied requests: succeeds and does not advance last_ts" {
  printf '100.000001\n' > "$STATE_DIR/last_ts"
  run bash "$SCRIPT"
  [ "$status" -eq 0 ]
  [ "$(cat "$STATE_DIR/last_ts")" = "100.000001" ]
  # The prompt must tell the agent to post nothing when nothing is unreplied.
  grep -F '未返信の依頼がなければ、Slack へは何も投稿しないでください' "$FAKE_CLAUDE_ARGS"
}

@test "success advances last_ts to the reported LAST_TS" {
  printf '100.000001\n' > "$STATE_DIR/last_ts"
  export FAKE_CLAUDE_OUTPUT="処理した依頼: 1件
LAST_TS=200.000002"
  run bash "$SCRIPT"
  [ "$status" -eq 0 ]
  [ "$(cat "$STATE_DIR/last_ts")" = "200.000002" ]
}

@test "a smaller reported LAST_TS never moves last_ts backwards" {
  printf '300.000003\n' > "$STATE_DIR/last_ts"
  export FAKE_CLAUDE_OUTPUT="LAST_TS=200.000002"
  run bash "$SCRIPT"
  [ "$status" -eq 0 ]
  [ "$(cat "$STATE_DIR/last_ts")" = "300.000003" ]
}

@test "missing LAST_TS in the reply leaves last_ts unchanged" {
  printf '100.000001\n' > "$STATE_DIR/last_ts"
  export FAKE_CLAUDE_OUTPUT="返信しました"
  run bash "$SCRIPT"
  [ "$status" -eq 0 ]
  [ "$(cat "$STATE_DIR/last_ts")" = "100.000001" ]
}

@test "claude failure exits non-zero and does not advance last_ts" {
  printf '100.000001\n' > "$STATE_DIR/last_ts"
  export FAKE_CLAUDE_EXIT=1
  export FAKE_CLAUDE_OUTPUT="boom
LAST_TS=999.000009"
  run bash "$SCRIPT"
  [ "$status" -eq 1 ]
  [ "$(cat "$STATE_DIR/last_ts")" = "100.000001" ]
}

@test "async during cooldown skips without calling claude" {
  now="$(date +%s)"
  printf '%s\n' "$now" > "$STATE_DIR/last_run"
  run env SLACK_DUET_CHECK_COOLDOWN=600 bash "$SCRIPT" async
  [ "$status" -eq 0 ]
  [[ "$output" == *"クールダウン中"* ]]
  [ ! -e "$FAKE_CLAUDE_CALLS" ]
  [ "$(cat "$STATE_DIR/last_run")" = "$now" ]
}

@test "async after cooldown records last_run and runs in the background" {
  printf '1\n' > "$STATE_DIR/last_run"
  printf '100.000001\n' > "$STATE_DIR/last_ts"
  export FAKE_CLAUDE_OUTPUT="LAST_TS=200.000002"
  run env SLACK_DUET_CHECK_COOLDOWN=600 bash "$SCRIPT" async
  [ "$status" -eq 0 ]
  [ "$(cat "$STATE_DIR/last_run")" -gt 1 ]
  # The background run should eventually advance last_ts via the mock.
  for _ in $(seq 1 50); do
    [ "$(cat "$STATE_DIR/last_ts")" = "200.000002" ] && break
    sleep 0.1
  done
  [ "$(cat "$STATE_DIR/last_ts")" = "200.000002" ]
}

@test "--dry-run prints the prompt without calling claude" {
  run bash "$SCRIPT" --dry-run
  [ "$status" -eq 0 ]
  [[ "$output" == *"C0000000000"* ]]
  [[ "$output" == *"mcp__claude_ai_Google_Calendar__list_events"* ]]
  [[ "$output" == *"mcp__claude_ai_Google_Calendar__list_calendars"* ]]
  [[ "$output" == *",WebSearch,WebFetch"* ]]
  [ ! -e "$FAKE_CLAUDE_CALLS" ]
}

@test "missing channel id is an error" {
  run env -u SLACK_DUET_CHANNEL_ID bash "$SCRIPT"
  [ "$status" -eq 1 ]
  [ ! -e "$FAKE_CLAUDE_CALLS" ]
}

@test "unknown argument is a usage error" {
  run bash "$SCRIPT" --bogus
  [ "$status" -eq 2 ]
}

@test "allowed tools include GitHub, Drive and write tools" {
  run bash "$SCRIPT" --dry-run
  [ "$status" -eq 0 ]
  for tool in \
    'Bash(gh pr list:*)' \
    'Bash(gh pr view:*)' \
    'Bash(gh pr checks:*)' \
    'mcp__claude_ai_Google_Drive__search_files' \
    'mcp__claude_ai_Google_Drive__read_file_content' \
    'mcp__claude_ai_Google_Drive__get_file_metadata' \
    'Bash(gh pr merge:*)' \
    'Bash(gh pr create:*)' \
    'mcp__claude_ai_Gmail__send_message' \
    'mcp__claude_ai_Gmail__reply' \
    ',Read,Edit,Write,' \
    'Bash(curl:*)' \
    'Bash(git clone:*)' \
    'Bash(git status:*)' \
    'Bash(git pull:*)' \
    'Bash(bats:*)' \
    'Bash(npm test:*)' \
    ',Glob,Grep,'; do
    [[ "$output" == *"$tool"* ]]
  done
  [[ "$output" != *"Google_Drive__create_file"* ]]
  [[ "$output" != *"Google_Drive__download_file_content"* ]]
  [[ "$output" != *"Google_Drive__share_file"* ]]

  run bash "$SCRIPT"
  [ "$status" -eq 0 ]
  grep -F 'Bash(gh pr checks:*)' "$FAKE_CLAUDE_ARGS"
  grep -F 'mcp__claude_ai_Google_Drive__read_file_content' "$FAKE_CLAUDE_ARGS"
}

@test "allowed tools include expanded Duet permissions" {
  run bash "$SCRIPT" --dry-run
  [ "$status" -eq 0 ]
  for tool in \
    'Bash(gh api:*)' 'Bash(gh workflow run:*)' \
    'Bash(gh issue list:*)' 'Bash(gh issue view:*)' 'Bash(gh issue create:*)' 'Bash(gh issue comment:*)' \
    'Bash(gh pr close:*)' 'Bash(gh pr comment:*)' 'Bash(gh pr review:*)' \
    'Bash(node:*)' 'Bash(python3:*)' 'Bash(make:*)' 'Bash(clasp:*)' \
    'Bash(rm:*)' 'Bash(chmod:*)' 'Bash(cat:*)' 'Bash(head:*)' 'Bash(tail:*)' \
    'Bash(tmux:*)' 'Bash(systemctl --user:*)' 'Bash(journalctl:*)' \
    'Bash(npm:*)' 'Bash(git:*)'; do
    [[ "$output" == *"$tool"* ]]
  done
  run bash "$SCRIPT"
  [ "$status" -eq 0 ]
  grep -F 'Bash(gh api:*)' "$FAKE_CLAUDE_ARGS"
  grep -F 'Bash(systemctl --user:*)' "$FAKE_CLAUDE_ARGS"
  grep -F 'Bash(npm:*)' "$FAKE_CLAUDE_ARGS"
  grep -F 'Bash(git:*)' "$FAKE_CLAUDE_ARGS"
}

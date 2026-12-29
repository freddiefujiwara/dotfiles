#!/usr/bin/env bats
#
# .test/setup_test.bats
#

setup() {
  ROOT="$(cd "$BATS_TEST_DIRNAME/.." && pwd)"
  SCRIPT="$ROOT/setup.sh"

  if [[ ! -f "$SCRIPT" ]]; then
    skip "setup.sh not found"
  fi

  TEST_DIR="$(mktemp -d)"
  export HOME="$TEST_DIR/home"
  export DOTFILES_DIR="$TEST_DIR/dotfiles"

  mkdir -p "$HOME" \
    "$DOTFILES_DIR/.bin" \
    "$DOTFILES_DIR/.test" \
    "$DOTFILES_DIR/.newsboat" \
    "$DOTFILES_DIR/.config" \
    "$DOTFILES_DIR/.codex" \
    "$DOTFILES_DIR/.gemini" \
    "$DOTFILES_DIR/.claude" \
    "$DOTFILES_DIR/vimrc"

  echo "stub" > "$DOTFILES_DIR/.bin/example"
  echo "stub" > "$DOTFILES_DIR/.test/example"
  echo "stub" > "$DOTFILES_DIR/.newsboat/example"
  echo "stub" > "$DOTFILES_DIR/.config/example"
  echo "stub" > "$DOTFILES_DIR/.codex/example"
  echo "stub" > "$DOTFILES_DIR/.gemini/settings.json"
  echo "{}" > "$DOTFILES_DIR/.claude/settings.json"
  echo "stub" > "$DOTFILES_DIR/.muttrc"
  echo "stub" > "$DOTFILES_DIR/vimrc/_vimrc"

  mkdir -p "$TEST_DIR/bin"
  cat <<'EOF' > "$TEST_DIR/bin/curl"
#!/usr/bin/env bash
set -euo pipefail
out=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -o)
      out="$2"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done

if [[ -z "$out" ]]; then
  exit 1
fi

mkdir -p "$(dirname "$out")"
echo "stub" > "$out"
EOF
  chmod +x "$TEST_DIR/bin/curl"
  export PATH="$TEST_DIR/bin:$PATH"
  export DOTFILES_SKIP_GOG=1
  export DOTFILES_SKIP_MISE=1
}

teardown() {
  rm -rf "$TEST_DIR"
}

@test "setup.sh makes installed .bin files executable even if the source is not" {
  chmod 644 "$DOTFILES_DIR/.bin/example"
  run bash "$SCRIPT"

  [ "$status" -eq 0 ]
  [ -x "$HOME/.bin/example" ]
}

@test "setup.sh appends the local newsboat fragment and leaves it untouched" {
  printf 'https://example.com/feed\n' > "$DOTFILES_DIR/.newsboat/urls"
  mkdir -p "$HOME/.newsboat"
  printf 'https://home.example/feed\n' > "$HOME/.newsboat/urls.local"

  run bash "$SCRIPT"

  [ "$status" -eq 0 ]
  grep -qx 'https://example.com/feed' "$HOME/.newsboat/urls"
  grep -qx 'https://home.example/feed' "$HOME/.newsboat/urls"
  [ "$(cat "$HOME/.newsboat/urls.local")" = 'https://home.example/feed' ]
}

@test "setup.sh installs dotfiles into HOME" {
  run bash "$SCRIPT"

  [ "$status" -eq 0 ]
  [ -d "$HOME/.bin" ]
  [ -d "$HOME/.test" ]
  [ -d "$HOME/.newsboat" ]
  [ -d "$HOME/.config" ]
  [ -f "$HOME/.gemini/settings.json" ]
  [ -L "$HOME/.claude/settings.json" ]
  [ -f "$HOME/.muttrc" ]
  [ -d "$DOTFILES_DIR/.vim" ]
  [ -L "$HOME/.vimrc" ]
  [ -L "$HOME/.vim" ]
  [ "$(readlink "$HOME/.vimrc")" = "$DOTFILES_DIR/vimrc/_vimrc" ]
  [ "$(readlink "$HOME/.vim")" = "$DOTFILES_DIR/.vim" ]
  [ -f "$HOME/.vim/autoload/plug.vim" ]
  [ -f "$HOME/.local/share/nvim/site/autoload/plug.vim" ]
}

@test "setup.sh bootstraps mise when not skipped" {
  unset DOTFILES_SKIP_MISE
  mkdir -p "$HOME/.local/bin"
  cat <<'EOS' > "$HOME/.local/bin/mise"
#!/usr/bin/env bash
echo "$@" >> "$HOME/mise.log"
EOS
  chmod +x "$HOME/.local/bin/mise"
  echo 'catt' > "$DOTFILES_DIR/requirements.txt"
  echo '{"dependencies":{"altd":"^0.2.2"}}' > "$DOTFILES_DIR/package.json"
  run bash "$SCRIPT"
  [ "$status" -eq 0 ]
  grep -q "use -g node@24 python@3.14 gh@latest" "$HOME/mise.log"
  grep -q "exec -- pip install" "$HOME/mise.log"
  grep -q "exec -- npm install -g altd@\^0.2.2" "$HOME/mise.log"
  grep -q "^reshim$" "$HOME/mise.log"
  grep -q "mise activate" "$HOME/.bashrc"
}

@test "setup.sh warns about missing tools" {
  run bash "$SCRIPT"
  [ "$status" -eq 0 ]
  [[ "$output" == *"WARNING: missing tools:"* ]]
  [[ "$output" == *"SETUP.md"* ]]
}

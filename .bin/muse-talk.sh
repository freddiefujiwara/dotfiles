#!/bin/sh
# Start a Muse voice call. Usage: muse-talk.sh [wake|now]
set -eu
mode="${1:-wake}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export MUSEGADGET_STATE_DIR="$HOME/.local/share/musegadget-state"
vm_id="$(cat "$HOME/.config/muse-vm-id")"
bin="$HOME/muse-gadget-sdk/linux/.venv-wakeword/bin/musegadget"
case "$mode" in
  wake) exec "$bin" voice-call --vm-id "$vm_id" --live --wake-word --wake-sensitivity high ;;
  now) exec "$bin" voice-call --vm-id "$vm_id" --live --no-wake-word ;;
  *) echo "usage: muse-talk.sh [wake|now]" >&2; exit 2 ;;
esac

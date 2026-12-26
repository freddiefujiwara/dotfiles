#!/bin/sh
# Connect to the MiraScreen Wi-Fi AP. Credentials live in a local-only
# config file (~/.config/mirascreen/config, mode 600), never in dotfiles.
set -eu
config="${XDG_CONFIG_HOME:-$HOME/.config}/mirascreen/config"
if [ ! -f "$config" ]; then
  echo "missing $config (see config.example in dotfiles)" >&2
  exit 1
fi
. "$config"
nmcli dev wifi list
nmcli dev wifi connect "$SSID" password "$PASSWORD"

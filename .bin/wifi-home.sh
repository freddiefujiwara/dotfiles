#!/bin/sh
# Connect to home Wi-Fi. Password is read from a local-only file.
set -eu
nmcli dev wifi list
nmcli dev wifi connect wifi.ze.gs password "$(cat "$HOME/.config/wifi-home.password")"

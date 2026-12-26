#!/bin/sh
# Connect to iPhone tethering. Password is read from a local-only file.
set -eu
nmcli dev wifi list
nmcli dev wifi connect iphone17promax.ze.gs password "$(cat "$HOME/.config/wifi-iphone-tethering.password")"

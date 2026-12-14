# Setup notes (new device)

Packages to install manually (apt / official installers):
- i3, i3status, alacritty, scrot
- google-chrome, viber
- ibus, ibus-mozc
- google-drive-ocamlfuse (then authenticate label "me" once)
- tailscale (official install script, then `sudo tailscale up`)

After that: clone dotfiles and run ./setup.sh.
i3/i3status/alacritty/gtk settings and gd.service restore from .config.

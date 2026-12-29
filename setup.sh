#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dotfiles_dir="${DOTFILES_DIR:-$script_dir}"

mkdir -p "$HOME/.bin" "$HOME/.test" "$HOME/.newsboat" "$HOME/.config" "$HOME/.gemini" "$HOME/.claude"
cp -a "$dotfiles_dir/.bin/." "$HOME/.bin/"
# .bin holds executable scripts only. Force the executable bit on the
# installed copies so a file whose mode was lost (e.g. committed as 100644)
# does not install as a non-executable "Permission denied" script.
find "$HOME/.bin" -type f -exec chmod +x {} +
cp -a "$dotfiles_dir/.test/." "$HOME/.test/"
cp -a "$dotfiles_dir/.newsboat/." "$HOME/.newsboat/"
# Feed URLs that must not live in this repository (they name
# home-server hosts) are kept in a local-only fragment. Append it to
# the installed urls file; the fragment itself is never written here,
# so it survives every setup run unchanged.
if [[ -f "$HOME/.newsboat/urls.local" && -f "$HOME/.newsboat/urls" ]]; then
  cat "$HOME/.newsboat/urls.local" >> "$HOME/.newsboat/urls"
fi
cp -a "$dotfiles_dir/.config/." "$HOME/.config/"
cp -a "$dotfiles_dir/.muttrc" "$HOME/"
cp -a "$dotfiles_dir/.codex/." "$HOME/.codex/"
cp -a "$dotfiles_dir/.gemini/settings.json" "$HOME/.gemini/"
# Claude Code user settings are shared across PCs via a symlink, so edits
# made by Claude land back in this repository. Credentials and
# settings.local.json stay local-only and are never stored here.
ln -sf "$dotfiles_dir/.claude/settings.json" "$HOME/.claude/settings.json"


rm -rf "$HOME/.vim"
rm -f "$HOME/.vimrc"
ln -s "$dotfiles_dir/vimrc/_vimrc" "$HOME/.vimrc"
mkdir -p "$dotfiles_dir/.vim"
ln -s "$dotfiles_dir/.vim" "$HOME/"

curl_bin="$(command -v curl)"
curl_args=(-fL --create-dirs)
if [[ "$curl_bin" == /mingw64/bin/curl ]]; then
  curl_args+=(--ssl-no-revoke)
fi
curl_args+=(-o)

"$curl_bin" "${curl_args[@]}" "$HOME/.vim/autoload/plug.vim" \
  https://raw.githubusercontent.com/junegunn/vim-plug/master/plug.vim
"$curl_bin" "${curl_args[@]}" "$HOME/.local/share/nvim/site/autoload/plug.vim" \
  https://raw.githubusercontent.com/junegunn/vim-plug/master/plug.vim

# gog (Google Photos Picker / Drive CLI) used by .bin/reel-import.
# Credentials and the keyring passphrase are local-only and never stored here.
gog_version="0.49.0"
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) gog_asset="gogcli_${gog_version}_linux_amd64.tar.gz" ;;
  Linux-aarch64) gog_asset="gogcli_${gog_version}_linux_arm64.tar.gz" ;;
  *) gog_asset="" ;;
esac
if [[ -n "$gog_asset" && -z "${DOTFILES_SKIP_GOG:-}" ]]; then
  mkdir -p "$HOME/.local/bin"
  "$curl_bin" "${curl_args[@]}" "/tmp/$gog_asset" \
    "https://github.com/openclaw/gogcli/releases/download/v${gog_version}/$gog_asset"
  tar xzf "/tmp/$gog_asset" -C "$HOME/.local/bin" ./gog
  chmod +x "$HOME/.local/bin/gog"
fi

# ThinkPad / desktop settings (no-op where tools are absent)
if command -v gsettings >/dev/null 2>&1; then
  gsettings set org.gnome.desktop.interface color-scheme 'prefer-dark' || true
  gsettings set org.gnome.desktop.interface gtk-theme 'Yaru-dark' || true
fi
if command -v google-drive-ocamlfuse >/dev/null 2>&1 && command -v systemctl >/dev/null 2>&1; then
  mkdir -p "$HOME/gd"
  systemctl --user daemon-reload || true
  systemctl --user enable gd.service || true
fi

# global npm tools (ze)
if command -v npm >/dev/null 2>&1 && [ -f "$HOME/.dotfiles/package.json" ]; then
  (cd "$HOME/.dotfiles" && npm install -g $(python3 -c 'import json;print(" ".join(f"{k}@{v}" for k,v in json.load(open("package.json"))["dependencies"].items()))') 2>/dev/null || true)
fi

# mise + node/python + pip/npm tools (new device bootstrap)
if [ -z "${DOTFILES_SKIP_MISE:-}" ]; then
  if ! command -v mise >/dev/null 2>&1 && [ ! -x "$HOME/.local/bin/mise" ]; then
    curl -fsSL https://mise.run | sh || true
  fi
  export PATH="$HOME/.local/bin:$PATH"
  if command -v mise >/dev/null 2>&1; then
    grep -q "mise activate" "$HOME/.bashrc" 2>/dev/null || echo 'eval "$(~/.local/bin/mise activate bash)"' >> "$HOME/.bashrc"
    mise use -g node@24 python@3.14 gh@latest || true
    [ -f "$dotfiles_dir/requirements.txt" ] && mise exec -- pip install -q -r "$dotfiles_dir/requirements.txt" || true
    mise reshim || true
    [ -f "$dotfiles_dir/package.json" ] && mise exec -- npm install -g $(python3 -c 'import json,sys;print(" ".join(f"{k}@{v}" for k,v in json.load(open(sys.argv[1]))["dependencies"].items()))' "$dotfiles_dir/package.json") || true
  fi
fi

# Warn about manually-installed tools that are missing
missing=""
for tool in i3 i3status alacritty scrot google-chrome viber ibus google-drive-ocamlfuse tailscale tmux git curl; do
  command -v "$tool" >/dev/null 2>&1 || missing="$missing $tool"
done
if [ -n "$missing" ]; then
  echo "WARNING: missing tools:$missing" >&2
  echo "See SETUP.md for manual install steps." >&2
fi

# remove stale x-cli symlink left by failed git installs
xcli_link="$(npm root -g 2>/dev/null)/@hafez/x-cli"
[ -L "$xcli_link" ] && rm -f "$xcli_link"
# x-cli fork needs a build step (dist/cli.js); skip if already built
xcli_dir="$(npm root -g 2>/dev/null)/@hafez/x-cli"
if [ -d "$xcli_dir" ] && [ ! -f "$xcli_dir/dist/cli.js" ]; then
  (cd "$xcli_dir" && npm install --ignore-scripts=false && npm run build) || true
fi

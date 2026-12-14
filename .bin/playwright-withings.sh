#!/usr/bin/env bash
set -euo pipefail

# Daily Withings journal fetch. The Node script lives in the independent
# freddiefujiwara/playwright-withings repository (same shape as
# playwright-mf); this wrapper clones it into a cache directory where npm
# dependencies and the Playwright browser are installed. Secrets stay in
# ~/.config/playwright-withings/ (config.json, auth.json, notify-to),
# never in either repository.

repo_url="https://github.com/freddiefujiwara/playwright-withings.git"
cache_dir="${XDG_CACHE_HOME:-$HOME/.cache}/playwright-withings"
app_dir="$cache_dir/app"
config_dir="$HOME/.config/playwright-withings"
log_file="$HOME/.logs/playwright-withings.log"
mkdir -p "$HOME/.logs"

mkdir -p "$cache_dir" "$config_dir"
chmod 700 "$config_dir" 2>/dev/null || true

exec 9>"$cache_dir/run.lock"
if ! flock -n 9; then
  echo "$(date -Is) playwright-withings: another run is in progress" >>"$log_file"
  exit 0
fi

notify_failure() {
  local notify_to=""
  if [[ -f "$config_dir/notify-to" ]]; then
    notify_to="$(cat "$config_dir/notify-to")"
  fi
  if [[ -n "$notify_to" ]] && command -v sendmail >/dev/null 2>&1; then
    {
      echo "To: $notify_to"
      echo "Subject: playwright-withings failed"
      echo
      echo "The daily Withings fetch failed. Last log lines:"
      tail -n 30 "$log_file" 2>/dev/null || true
    } | sendmail -t || true
  fi
}

run() {
  rm -rf "$app_dir"
  if ! git clone --depth 1 "$repo_url" "$app_dir"; then
    # Fall back to a local checkout when the network clone fails.
    [[ -d "$HOME/playwright-withings" ]] || return 1
    mkdir -p "$app_dir"
    cp -a "$HOME/playwright-withings/." "$app_dir/"
    rm -rf "$app_dir/.git"
  fi
  cd "$app_dir"
  npm ci --omit=dev --ignore-scripts --no-audit --no-fund
  npx playwright install chromium
  node withings.js "$@"
}

echo "$(date -Is) playwright-withings: start" >>"$log_file"
if run "$@" >>"$log_file" 2>&1; then
  echo "$(date -Is) playwright-withings: ok" >>"$log_file"
else
  status=$?
  echo "$(date -Is) playwright-withings: failed (exit $status)" >>"$log_file"
  notify_failure
  exit "$status"
fi

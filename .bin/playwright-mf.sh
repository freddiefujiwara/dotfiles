#!/usr/bin/env bash
set -euo pipefail
# 1. PATHにmiseを追加（これで絶対パスが不要になります）
export PATH="/home/fumikazu/.local/share/mise/shims:/home/fumikazu/.local/bin:$PATH"

# 2. スクリプト全体の出力をログに回す（各行の >> ~/.logs/playwright-mf.log 2>&1 が不要になります）
mkdir -p ~/.logs
exec >> ~/.logs/playwright-mf.log 2>&1
# --- failure notification (added 2026-11-06) ---
# Notification address lives outside the repo: ~/.config/playwright-mf/notify-to
# (same pattern as the GAS URL in ~/.config/playwright-mf/gas-url). Falls back
# to the local user when the file is missing so alerts are never lost silently.
NOTIFY_TO="$(cat ~/.config/playwright-mf/notify-to 2>/dev/null || echo fumikazu)"
notify_failure() {
  rc=$?
  if [ $rc -ne 0 ]; then
    {
      echo "To: $NOTIFY_TO"
      echo "Subject: [ze] playwright-mf FAILED rc=$rc"
      echo "Content-Type: text/plain; charset=UTF-8"
      echo ""
      echo "playwright-mf.sh failed (rc=$rc)"
      date
      echo "--- last 40 lines of log ---"
      tail -n 40 ~/.logs/playwright-mf.log
    } | "${PLAYWRIGHT_MF_SENDMAIL:-/usr/sbin/sendmail}" -t
  fi
}
trap notify_failure EXIT

rm -f ~/gd/API/assets/*.csv
# 月別XMLは最初に消さない（途中で失敗すると過去月が空になるため）。
# 各月は生成に成功した時点で差し替え、古いものは後段で掃除する。

cd /tmp
rm -rf playwright-mf
git clone https://github.com/freddiefujiwara/playwright-mf.git
cd playwright-mf

npm i
npx playwright install chromium  # added 2026-11-06: keep browser binaries in sync

# アカウント更新
# 対象口座の一覧（金融機関名と口座ニックネーム）は公開リポジトリに
# 置かず、GAS URL と同じくサーバー上の設定ファイルから読む。
# 形式: 1行に1口座（例: 楽天証券@freddie）。空行は無視する。
ACCOUNTS_FILE="$HOME/.config/playwright-mf/accounts"
if [ ! -r "$ACCOUNTS_FILE" ]; then
  echo "accounts file not found: $ACCOUNTS_FILE" >&2
  exit 1
fi
while IFS= read -r account; do
  if [ -n "$account" ]; then
    node accounts-update.js "$account"
  fi
done < "$ACCOUNTS_FILE"

sleep 60

node bs-portfolio.js | ~/.bin/mf-to-csv.sh ~/gd/API/assets
node bs-liability.js | ~/.bin/mf-liability-to-csv.sh ~/gd/API/assets
node bs-history.js | tee ~/gd/API/assets/bs-history.json | ~/.bin/mf-history-to-csv.sh ~/gd/API/assets

# 入出金は「対象月を絶対指定」で取る。cf.js が見出しと明細の日付を検証し、
# 対象月と違う月は異常終了するので、ズレた月がそのまま保存されることはない。
#
# ~/gd（Driveマウント）への保存は、上書き時に旧ファイルがゴミ箱へ移された
# 直後に新規作成が Input/output error で失敗し、その月だけ欠損することがある
# （2026-12-09 に mfcf.202512.xml で発生）。一時名で書き出して内容を検証して
# から置き換え、失敗時は少し待ってリトライする。
install_to_assets() {
  local src=$1 dest=$2 try
  for try in 1 2 3; do
    if cp "$src" "$dest.tmp.$$" && cmp -s "$src" "$dest.tmp.$$" \
      && mv "$dest.tmp.$$" "$dest" && cmp -s "$src" "$dest"; then
      return 0
    fi
    rm -f "$dest.tmp.$$"
    echo "install_to_assets: attempt $try/3 failed for $dest" >&2
    sleep 10
  done
  return 1
}

# 1か月の保存失敗で残りの月を巻き込まないよう、失敗月をためて最後にまとめて
# 異常終了する（EXIT trap の FAILED メールは従来どおり飛ぶ）。
failed_months=""

node cf.js --month "$(date +%Y-%m)" | MFCF_YEAR="$(date +%Y)" ~/.bin/mfcf-to-rss.sh > /tmp/mfcf.current.xml
install_to_assets /tmp/mfcf.current.xml ~/gd/API/assets/mfcf.$(date +%Y%m).xml || failed_months="$failed_months $(date +%Y%m)"

# 月の計算は月初日基準にする（実行日が月末だと "N months ago" が月を飛ばすため）
month_anchor=$(date +%Y-%m-01)
for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
  ym=$(date -d "$month_anchor -$i months" +%Y%m)
  node cf.js --month "$(date -d "$month_anchor -$i months" +%Y-%m)" | MFCF_YEAR="$(date -d "$month_anchor -$i months" +%Y)" ~/.bin/mfcf-to-rss.sh > /tmp/"mfcf.$ym.xml" \
    && install_to_assets /tmp/"mfcf.$ym.xml" ~/gd/API/assets/mfcf.$ym.xml \
    || failed_months="$failed_months $ym"
done

if [ -n "$failed_months" ]; then
  echo "playwright-mf: failed to save months:$failed_months" >&2
  exit 1
fi

# 月別ファイルは削除しない（遡及取得した過去月分も含め、置いたファイルは保持する）

rm -rf playwright-mf

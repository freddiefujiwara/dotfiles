#!/usr/bin/env python3
"""Aggregate UrlFetch daily counts from GAS deployments and warn on thresholds.

Config: ~/.config/urlfetch-stats/config.json (mode 600, never in the repo)
  [{"name": "weather-gas", "url": "https://script.google.com/.../exec",
    "token": "...", "method": "GET"}]
Optional top-level object instead of a list:
  {"gas": [...same entries...], "alert": {"command": "...", "webhook": "..."}}
Tokens live only in that local config (mode 600), never in the repo.
ai-gas needs owner session/idToken instead of a stats token; put the
credential in "token" and set "auth": "session" or "idToken".
url-fetch-gas uses POST {"token": ..., "action": "urlfetch_stats"}.

The aggregation runs outside Apps Script (a cron job on ze), so reading the
counters costs no GAS UrlFetch at all.

cron on ze (every 15 minutes):
  */15 * * * * $HOME/.bin/urlfetch-stats.py --warn >> $HOME/.logs/urlfetch-stats.log 2>&1

The alert route is configured, not hard-coded: "alert": {"command": "..."} in
the config, or --alert-command / --alert-webhook. Point it at the route that
already reaches him (Slack #muse or the Google Home speaker).

Warning: with --warn the Pacific-time daily total across every entry is
compared with the account-wide 20,000 UrlFetch/day quota at 50 / 70 / 85 %
(10,000 / 14,000 / 17,000). Each (Pacific date, threshold) pair warns once;
the state lives in ~/.local/state/urlfetch-stats/alerts.json. An entry that
fails to answer, or answers with a body that carries no counters, is reported
as missing and the total is printed as a lower bound (">="), never as zero,
so a partly broken collector cannot hide a real crossing.
"""
import argparse
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import urllib.request
from datetime import date, datetime, timedelta, timezone

NO_COUNTS = "NoCounts"
DAILY_LIMIT = 20000
THRESHOLDS = ((10000, 50), (14000, 70), (17000, 85))
STATE_KEEP_DAYS = 7
DEFAULT_CONFIG = pathlib.Path.home() / ".config/urlfetch-stats/config.json"
DEFAULT_STATE = pathlib.Path.home() / ".local/state/urlfetch-stats/alerts.json"


def _nth_sunday(year, month, n):
    first = date(year, month, 1)
    first_sunday = 1 + (6 - first.weekday()) % 7
    return date(year, month, first_sunday + 7 * (n - 1))


def _pacific_offset(day):
    """UTC offset for a US Pacific calendar day (second Sunday in March to
    the first Sunday in November is PDT)."""
    return timedelta(hours=-7) if _nth_sunday(day.year, 3, 2) <= day < _nth_sunday(day.year, 11, 1) else timedelta(hours=-8)


def pacific_now(now=None):
    """The current time in America/Los_Angeles, without needing tzdata."""
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    try:
        from zoneinfo import ZoneInfo
        return now.astimezone(ZoneInfo("America/Los_Angeles"))
    except Exception:
        utc = now.astimezone(timezone.utc)
        guess = utc + _pacific_offset(utc.date())
        return (utc + _pacific_offset(guess.date())).replace(tzinfo=timezone.utc)


def pacific_today(now=None):
    """The Pacific-time date the UrlFetch quota counts against."""
    return pacific_now(now).strftime("%Y-%m-%d")


def fetch(entry, opener=urllib.request.urlopen):
    url = entry["url"]
    token = entry.get("token", "")
    if entry.get("method") == "POST":
        req = urllib.request.Request(
            url, data=json.dumps({"token": token, "action": "urlfetch_stats"}).encode(),
            headers={"Content-Type": "text/plain"})
    else:
        auth = entry.get("auth", "token")
        key = {"token": "token", "session": "sessionToken", "idToken": "idToken"}[auth]
        req = urllib.request.Request(f"{url}?action=urlfetch_stats&{key}={token}")
    with opener(req, timeout=30) as res:
        return json.loads(res.read())


def counts_of(payload):
    if not isinstance(payload, dict):
        return {}
    for key in ("counts", "days", "stats"):
        if isinstance(payload.get(key), dict):
            return {str(k): int(v) for k, v in payload[key].items()
                    if isinstance(v, (int, float))}
    return {str(k): int(v) for k, v in payload.items()
            if isinstance(v, (int, float)) and k not in ("ok",)}


def has_counters(payload):
    """Whether the response body really carries UrlFetch counters.

    A 200 whose body has some other shape ({"ok": true}) says nothing about
    the counters, so it is not "zero fetches": it counts as not retrieved.
    {"counts": {}} does say zero and stays a confirmed zero.
    """
    if not isinstance(payload, dict):
        return False
    for key in ("counts", "days", "stats"):
        if isinstance(payload.get(key), dict):
            return True
    return any(isinstance(v, (int, float)) and not isinstance(v, bool)
               for k, v in payload.items() if k != "ok")


def latest_day(counts):
    """The newest key that is really a date; other keys are not days."""
    days = []
    for key in counts:
        try:
            datetime.strptime(str(key), "%Y-%m-%d")
        except ValueError:
            continue
        days.append(str(key))
    if not days:
        return "-", 0
    day = max(days)
    return day, counts[day]


def aggregate(entries, fetch_fn=fetch):
    rows, totals = [], {}
    for entry in entries:
        try:
            payload = fetch_fn(entry)
            if has_counters(payload):
                counts, error = counts_of(payload), None
            else:
                counts, error = {}, NO_COUNTS
        except Exception as exc:  # keep going; report per-GAS failure
            counts, error = {}, type(exc).__name__
        rows.append({"name": entry["name"], "counts": counts, "error": error})
        for day, n in counts.items():
            totals[day] = totals.get(day, 0) + n
    return {"rows": rows, "totals": totals,
            "missing": [r["name"] for r in rows if r["error"]]}


def threshold_for(total):
    """Highest 50/70/85 % threshold the total has reached, or None."""
    for limit, pct in reversed(THRESHOLDS):
        if total >= limit:
            return limit, pct
    return None


def _pcts(value):
    """Threshold percentages read out of a state file, never raising.

    A day entry may be a bare number or a list; anything unreadable is
    dropped, the same way a corrupt state file is ignored.
    """
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        value = [value]
    if not isinstance(value, (list, tuple, set)):
        return []
    out = set()
    for item in value:
        if isinstance(item, bool):
            continue
        try:
            out.add(int(item))
        except (TypeError, ValueError):
            continue
    return sorted(out)


def load_state(path=None):
    path = pathlib.Path(path or DEFAULT_STATE)
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        return {"alerts": {}}
    raw = data.get("alerts") if isinstance(data, dict) else None
    alerts = {}
    if isinstance(raw, dict):
        for day, pcts in raw.items():
            readable = _pcts(pcts)
            if readable:
                alerts[str(day)] = readable
    return {"alerts": alerts}


def save_state(state, path=None, today=None):
    path = pathlib.Path(path or DEFAULT_STATE)
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = state.get("alerts") if isinstance(state, dict) else None
    keep = {}
    if isinstance(raw, dict):
        for day, pcts in raw.items():
            readable = _pcts(pcts)
            if readable:
                keep[str(day)] = readable
    if today:
        floor = (datetime.strptime(today, "%Y-%m-%d").date()
                 - timedelta(days=STATE_KEEP_DAYS)).isoformat()
        keep = {d: v for d, v in keep.items() if d >= floor}
    fd, tmp = tempfile.mkstemp(dir=str(path.parent))
    try:
        with os.fdopen(fd, "w") as fh:
            json.dump({"alerts": keep}, fh, ensure_ascii=False, indent=2, sort_keys=True)
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def format_alert(day, total, limit, pct, result):
    top = sorted(((r["name"], r["counts"].get(day, 0)) for r in result["rows"]),
                 key=lambda item: -item[1])[:3]
    share = total * 100 // DAILY_LIMIT
    lines = [f"UrlFetch {day} (PT) 合計 {total:,} / {DAILY_LIMIT:,} 回 ({share}%)。"
             f"{pct}% ({limit:,}) を超えました。"]
    if result["missing"]:
        lines.append("未取得: " + ", ".join(result["missing"]) + "（合計は下限）")
    if any(count for _, count in top):
        lines.append("内訳: " + ", ".join(f"{name} {count:,}" for name, count in top))
    return "\n".join(lines)


def deliver(text, command=None, webhook=None, out=sys.stdout):
    """Send the alert through an existing route.

    command: a shell command that receives the message on stdin and exits 0
             on success (e.g. a Slack webhook post or a Google Home speaker).
    webhook: a Slack incoming-webhook URL.
    Neither configured: print the message and report it as not delivered.
    """
    if command:
        proc = subprocess.run(command, shell=True, input=text.encode(),
                              capture_output=True)
        return proc.returncode == 0
    if webhook:
        req = urllib.request.Request(
            webhook, data=json.dumps({"text": text}).encode(),
            headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=15) as res:
                return 200 <= res.status < 300
        except Exception:
            return False
    print(text, file=out)
    return False


def _load_config(path):
    data = json.loads(pathlib.Path(path).read_text())
    if isinstance(data, dict):
        return data.get("gas", []), data.get("alert", {}) or {}
    return data, {}


def main(argv=None, config_path=None, fetch_fn=fetch, out=sys.stdout, now=None,
         state_path=None, warn=False, alert_command=None, alert_webhook=None,
         dry_run=False):
    entries, alert_cfg = _load_config(config_path or DEFAULT_CONFIG)
    result = aggregate(entries, fetch_fn)
    for row in result["rows"]:
        newest = latest_day(row["counts"])
        print(f"{row['name']}: {newest[0]}={newest[1]}"
              + (f" error={row['error']}" if row["error"] else ""), file=out)
    for day in sorted(result["totals"]):
        suffix = f">={result['totals'][day]} (lower bound)" if result["missing"] else f"={result['totals'][day]}"
        print(f"TOTAL {day}{suffix}", file=out)

    day = pacific_today(now)
    total = result["totals"].get(day, 0)
    status = 0 if not result["missing"] else 1

    if warn:
        crossed = threshold_for(total)
        if crossed:
            limit, pct = crossed
            state = load_state(state_path)
            seen = set(state["alerts"].get(day, []))
            if pct not in seen:
                text = format_alert(day, total, limit, pct, result)
                command = alert_command or alert_cfg.get("command")
                webhook = alert_webhook or alert_cfg.get("webhook")
                if dry_run:
                    print(f"[dry-run] {text}", file=out)
                elif deliver(text, command, webhook, out=out):
                    print(text, file=out)
                    state["alerts"].setdefault(day, [])
                    state["alerts"][day] = sorted(seen | {pct})
                    save_state(state, state_path, today=day)
                    print(f"ALERT {day} {pct}% sent", file=out)
                else:
                    print(text, file=out)
                    print(f"ALERT {day} {pct}% not delivered", file=out)
                    status = 3
    return status


def cli(argv=None):
    parser = argparse.ArgumentParser(description="Aggregate GAS UrlFetch counts and warn at 50/70/85 %.")
    parser.add_argument("--config", help="config JSON (default ~/.config/urlfetch-stats/config.json)")
    parser.add_argument("--state", help="alert state JSON (default ~/.local/state/urlfetch-stats/alerts.json)")
    parser.add_argument("--today", help="Pacific date to evaluate (default: today in America/Los_Angeles)")
    parser.add_argument("--warn", action="store_true", help="evaluate the 50/70/85 %% thresholds")
    parser.add_argument("--alert-command", help="shell command that receives the alert on stdin")
    parser.add_argument("--alert-webhook", help="Slack incoming-webhook URL")
    parser.add_argument("--dry-run", action="store_true", help="print the alert without sending or recording it")
    parser.add_argument("--json", action="store_true", help="print the aggregate as JSON")
    args = parser.parse_args(argv)
    now = None
    if args.today:
        now = datetime.strptime(args.today, "%Y-%m-%d").replace(
            hour=12, tzinfo=timezone.utc)
    if args.json:
        entries, _ = _load_config(args.config or DEFAULT_CONFIG)
        result = aggregate(entries)
        print(json.dumps(result, ensure_ascii=False, sort_keys=True))
        return 0 if not result["missing"] else 1
    return main(config_path=args.config, now=now, state_path=args.state,
                warn=args.warn, alert_command=args.alert_command,
                alert_webhook=args.alert_webhook, dry_run=args.dry_run)


if __name__ == "__main__":
    raise SystemExit(cli())

#!/usr/bin/env python3
"""Aggregate UrlFetch daily counts from GAS deployments.

Config: ~/.config/urlfetch-stats/config.json
  [{"name": "weather-gas", "url": "https://script.google.com/.../exec",
    "token": "...", "method": "GET"}]
Tokens live only in that local config (mode 600), never in the repo.
ai-gas needs owner session/idToken instead of a stats token; put the
credential in "token" and set "auth": "session" or "idToken".
url-fetch-gas uses POST {"token": ..., "action": "urlfetch_stats"}.
"""
import json, pathlib, sys, urllib.request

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

def aggregate(entries, fetch_fn=fetch):
    rows, totals = [], {}
    for entry in entries:
        try:
            counts = counts_of(fetch_fn(entry))
            error = None
        except Exception as exc:  # keep going; report per-GAS failure
            counts, error = {}, type(exc).__name__
        rows.append({"name": entry["name"], "counts": counts, "error": error})
        for day, n in counts.items():
            totals[day] = totals.get(day, 0) + n
    return {"rows": rows, "totals": totals}

def main(argv=None, config_path=None, fetch_fn=fetch, out=sys.stdout):
    path = config_path or pathlib.Path.home() / ".config/urlfetch-stats/config.json"
    entries = json.loads(pathlib.Path(path).read_text())
    result = aggregate(entries, fetch_fn)
    for row in result["rows"]:
        latest = max(row["counts"].items(), default=("-", 0))
        print(f"{row['name']}: {latest[0]}={latest[1]}"
              + (f" error={row['error']}" if row["error"] else ""), file=out)
    for day in sorted(result["totals"]):
        print(f"TOTAL {day}={result['totals'][day]}", file=out)
    return 0 if all(not r["error"] for r in result["rows"]) else 1

if __name__ == "__main__":
    raise SystemExit(main())

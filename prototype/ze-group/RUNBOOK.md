# ze group store: live service runbook (04)

`service.mjs` runs the ledger, the HTTP/SSE API and Slack collection in one process under
`systemd --user` as `ze-group@<instance>`. Each instance is isolated by its own port, data
directory, secrets file and `allowRooms` / `allowChannels` lists.

## Connection spec (for GAS / 05)

Base: `http://127.0.0.1:<listenPort>` (staging 18931). A public route through nginx is a separate, approved step.

Every GAS call is signed with HMAC-SHA256:

| header | value |
|---|---|
| `x-ze-timestamp` | unix seconds; ±300 s |
| `x-ze-nonce` | `[A-Za-z0-9_-]{16,64}`; each nonce is accepted once |
| `x-ze-signature` | hex HMAC-SHA256(secret, `METHOD \n PATH?QUERY \n timestamp \n nonce \n sha256hex(body)`) |

The reference implementation is `staging/gas-call.mjs` (`auth.mjs#sign`).

| call | who | body | reply (metadata only) |
|---|---|---|---|
| `POST /rooms/:room/watch` | GAS | `{room_id, channel_id, thread_ts}` | `{ok, watching, reconcile:{ok, head_seq} or {ok:false, error}}`. Registers the thread and runs a full read; idempotent. A watch after final/stop revives it (48 h start rule still applies). |
| `POST /rooms/:room/final` | GAS | same | `{ok, final_at, reconcile}`. Runs a full read, then marks final; watching stops 15 min later after one last full read. |
| `POST /rooms/:room/messages` | GAS | 02 v1 message | `{ok, duplicate, seq, client_message_id, delivery, marker}`; `client_message_id` is the stored id (`slack:<ch>:<ts>` if collection came first): use it for delivery. 409 on a fingerprint or client_message_id conflict |
| `POST /rooms/:room/delivery` | GAS | `{room_id, client_message_id, delivery, marker}` | same as above; monotonic |
| `GET /rooms/:room/messages?after_seq=N&limit=50` | browser (Bearer: GAS viewer token or per-user token) or GAS | – | `{messages, next_seq, has_more, head_seq}` |
| `GET /rooms/:room/events` | browser | – | SSE `retry: 3000`, `id: <seq>`, `event: head`, `data: {"seq":N}`; no body. Read with `fetch` + stream (EventSource cannot send Authorization; never put the token in the URL). On reconnect, page from your last seq. |
| `GET /healthz` | anyone | – | `{ok, mode, enabled, slack, watches, gas_notify_pending}`; no room data |

### Browser viewer token (ai-gas #71 `zeViewerToken`)

`base64url(JSON {v:1, room, exp}).hex HMAC-SHA256(secret, "viewer\n" + room + "\n" + exp)`, same secret as GAS⇄ze.
ze recomputes in constant time and accepts only `exp` in (now, now + 600 s + 60 s skew] and `room` equal to the path room.
Read-only (GET messages/events). 401 tampered/expired/far-future, 403 other room. Per-user `users[].tokenSha256` still works.

### CORS

`allowOrigins` (exact `https://host[:port]`, no `*`). Preflight (`OPTIONS`) is answered 204 only for an allowed origin, GET, header `Authorization` only,
and GET messages/events of an allowed room; everything else 403. No credentials/cookies. `Vary: Origin` always.

### ze → GAS metadata callback (`gasCallbackUrl`, required in production)

`POST <gasCallbackUrl>` JSON `{action:"ze_group_callback", timestamp, nonce, signature, event_json}`,
`signature = hex HMAC-SHA256(secret, "POST\nze_group_callback\n" + timestamp + "\n" + nonce + "\n" + sha256hex(event_json))`,
`event_json` = `{"type":"head"|"final","room_id":…,"head_seq":N}` (never a body). Sent on every ledger append (coalesced per room/type,
newest head_seq wins) and on final. Success = 2xx and `{ok:true}`. Failure retries with back-off 2 s → 5 min, fresh nonce each try,
and never blocks Slack collection or the ledger. Pending count is in `/healthz`.

### Origin contract for reconciliation (agree with 05)

Absence from a complete Slack read tombstones only rows ze collected from Slack (`client_message_id` = `slack:<ch>:<ts>`).
GAS-origin rows (any other id, also after they merge with the Slack copy) are kept and counted as `kept_gas`.
A real Slack deletion is still kept: an explicit Slack deletion (`message_deleted`/`tombstone`) tombstones any row, and tombstones stay sticky.
Production config must map agent bots in `authors`, so a Slack-collected agent row never conflicts with the GAS-posted copy.

Status codes: 401 unsigned or bad signature, stale timestamp, or replayed nonce; 404 room not in `allowRooms`; 400 channel not in `allowChannels`, or bad ts; 503 `enabled:false` or no Slack token.

## Collection schedule

- Incremental `conversations.replies` (with `oldest`) every `pollIntervalMs` (default 20 s). The cursor advances only after a complete read.
- Full-page reconciliation (06 `reconcile`) runs:
  - on watch
  - every `reconcileIntervalMs` (default 15 min)
  - before final
  - at service start (restart)
  - once more before a watch stops
- A failed, partial, or 429 read deletes nothing and moves no cursor. It backs off by `max(pollIntervalMs, Retry-After)`.
- Watches persist in `<dataDir>/watches.json`, replaced atomically with mode 0600.

## Files

```
~/.config/ze-group-<inst>/config.json   0600  {mode, listenHost, listenPort, dataDir, secretsFile, slackApiBase,
                                               allowRooms, allowChannels, users:[{user,tokenSha256,rooms}], authors,
                                               pollIntervalMs, reconcileIntervalMs, enabled}
~/.config/ze-group-<inst>/secrets.json  0600  {hmacSecret, slackToken}   (never logged, never in the repo)
~/.local/share/ze-group-<inst>/         0700  <room>.jsonl, watches.json
```

## Staging (isolated; already verified)

```sh
cp prototype/ze-group/systemd/ze-group@.service ~/.config/systemd/user/
# drop-in ExecStart= pointing at the checkout under test; fake Slack on 127.0.0.1:18932
systemctl --user daemon-reload && systemctl --user start ze-group-fake-slack-staging ze-group@staging
node prototype/ze-group/staging/live-check.mjs ~/.config/ze-group-staging/config.json ~/.config/ze-group-staging/viewer-token <phase>
```

### Staging against the real Slack API (read only, one test thread)

Needs a dedicated read-only app (bot scope `groups:history` only, no `chat:write`) that is a
member of one private test channel only, and its token in `secrets.json` (0600) via
`set-slack-token.py`. The token is never printed, put in argv, env or logs.

```sh
# config.json (0600): slackApiBase=https://slack.com/api, allowChannels=[<test channel>] only,
# a fresh dataDir, pollIntervalMs=20000, reconcileIntervalMs=900000. Keep a backup of the old file.
systemctl --user stop ze-group-fake-slack-staging
systemctl --user restart ze-group@staging            # staging only; production untouched
R="node prototype/ze-group/staging/real-check.mjs ~/.config/ze-group-staging/config.json ~/.config/ze-group-staging/viewer-token"
$R watch <channel> <thread_ts>          # watch, idempotent re-watch, deny unsigned/other room/other channel, compare
$R sse <channel> <thread_ts>            # connect, drop, reconnect; resume after_seq
systemctl --user restart ze-group@staging
$R after-restart <channel> <thread_ts> <head_seq from watch>
journalctl --user -u ze-group@staging --no-pager -o cat | grep -c xox   # expect 0
```

`real-check.mjs` refuses to run unless the instance allows exactly that one channel and one
room. 429 / partial / failed reads are exercised only against the fake Slack (unit tests and
`live-check.mjs fail`); they are not induced on the real API.

Tear-down after QA: stop `ze-group@staging`, restore the fake-Slack `config.json` backup,
remove the real `slackToken` from `secrets.json`, delete the staging-real data dir, then
(owner) uninstall the app / revoke its token and archive the test channel.

## Cut-over (production). Each step needs separate approval; none has been done.

1. Merge this PR. `setup.sh` does not install the unit.
2. Create `~/.config/ze-group-production/` with a new HMAC secret and a Slack token that has read scope for the group channel. This is a secret configuration change. Hand the same HMAC secret to GAS Script Properties (05).
3. `systemctl --user enable --now ze-group@production` on a new port. Check `/healthz`.
4. Run 06 `migrate.mjs` dry-run per active room. Then `--apply --snapshot-dir` with the collector for that room stopped.
5. Add the nginx route (`/ze-group/` → 127.0.0.1:<port>, `proxy_buffering off` for SSE). This is a routing change.
6. GAS feature flag on (05). New group threads call `watch` and `final`. Browsers read from ze.
7. Watch head_seq, conflicts, and failure counts in the journal for 48 h before old GAS scanning is retired.

## Rollback to the existing GAS route

- Primary: switch the GAS feature flag off (05). GAS scanning resumes and browsers read through GAS again. ze needs no change.
- ze side: set `"enabled": false` and restart. Reads keep working; watch and final return 503 and nothing polls Slack. Or run `systemctl --user stop ze-group@<inst>`.
- Data: the JSONL files are append-only. 06 `--rollback <manifest>` restores a pre-apply snapshot byte for byte, verified by sha256.
- Nothing in the GAS path is deleted by this service, so rollback needs no data restore on the GAS side.

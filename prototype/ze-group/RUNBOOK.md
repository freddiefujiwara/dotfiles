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
When GAS uses one shared sender for both human and relayed messages, explicitly map that bot/user ID to `user`.
Only an explicitly mapped shared bot's exact trailing room-local `[/ai-group:msg:…]` or
`[/ai-group:reply:…]` marker is recognized; reply recipient must match the leading agent label.
The managed root is metadata and is not displayed. Managed bodies decode Slack entities once and
remove the trailing marker and relay label, matching the GAS POST fingerprint.
Map the GAS owner user ID to `user` too for direct human Slack posts. Owner direct replies
with no managed marker/agent prefix use the same entity-decoded text as GAS adoption; ze
retains Slack file references even though GAS adoption has none. Only the deterministic
direct-adoption marker for the exact Slack timestamp allows that representation difference.
Keep all visible reply text, including the non-forwarded-file notice: the exact same reply marker,
recipient and body with one such suffix is compatible only across a Slack/GAS pair. Never remove
the suffix unconditionally. The GAS client ID maximum is 144 characters (80-character request ID).
Without a valid marker from the shared bot, a prefix alone does not assign an agent author.
A duplicated marker at a different Slack timestamp aborts reconciliation before any writes/deletes;
dry-run reports conflicts and exits nonzero. Ambiguous historical marker lookup returns no result.
For first backfill, compare visible row counts (exclude the managed root), author counts, and zero conflicts before enabling.
If any old ledger used the previous author/body rules, do not reuse it: keep it intact and backfill a fresh private ledger after approval.

Status codes: 409 full reconciliation has conflicts or invalid rows (watch/final fail and stop is not committed; retry uses a full read), 401 unsigned or bad signature, stale timestamp, or replayed nonce; 404 room not in `allowRooms`; 400 channel not in `allowChannels`, or bad ts; 503 `enabled:false`, no Slack token, or incomplete/unavailable Slack read.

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

### Production-shaped staging run (F series, fake Slack + fake GAS)

```sh
node prototype/ze-group/staging/e2e-f.mjs     # 127.0.0.1:18941-18943, private temp dir, removed afterwards
```

One `mode: "production"` instance (authors and `gasCallbackUrl` required, 1 room / 1 channel) against
`fake-slack.mjs` and `fake-gas.mjs` (verifies callbacks like ai-gas #71 `verifyZeCallback`). Checks F1 config and file modes,
F2 watch and signed head callback (metadata only), F3 viewer token / HMAC / room / channel boundaries,
F4 GAS outage (collection continues, callbacks queue and drain to the newest head), F5 restart reconciliation,
F6 final callback, F7 rollback `enabled:false` (503, reads OK, zero Slack calls), F8 06 dry-run → `--apply --snapshot-dir` → `--rollback`
byte-identical, F9 no secret in the log, F10/F11 restart with a pending head/final callback (no new Slack changes, one signed metadata notification each). Prints counts and verdicts only. It touches no systemd unit, no real Slack and no GAS.

## Cut-over (production). Each step needs separate approval; none has been done.

Fixed scope for the first cut-over: **one room, one channel**. `service.mjs` accepts lists of
one or more entries, so this is an operating rule. Production `config.json` has exactly one `allowRooms`
entry and one `allowChannels` entry. GAS `ZE_GROUP_ROOMS` names that same single room (never `*`).

0. Baseline: record the UrlFetch counts for the last 3 PT days before anything changes:
   `GET <ai-gas /exec>?action=urlfetch_stats` (stats token or owner session). Keep only the numbers.
1. Merge the PR. `setup.sh` does not install the unit.
2. Slack app (owner): a new internal app with bot scopes for reading the one group channel only:
   `channels:history` for a public channel, or `groups:history` for a private one. No `chat:write`, no other scope.
   Invite it to that channel only. Keep the scope screen as evidence (no token in it).
3. Secrets (owner, by hand). `~/.config/ze-group-production/` is 0700. `secrets.json` is 0600 `{hmacSecret, slackToken}`.
   `hmacSecret` is new (32+ chars). Put the same value in the GAS Script Property `ZE_GROUP_HMAC_SECRET` (05).
   The token goes in through `set-slack-token.py`. Never print a value, or put it in argv, env or logs.
4. `config.json` (0600): `mode:"production"`, `listenHost:"127.0.0.1"`, a new `listenPort` (not 18931/18941), a new `dataDir`,
   `allowRooms:[<room>]`, `allowChannels:[<channel>]`, `authors` (agent bot ids → muse/instinct/duet),
   `gasCallbackUrl:<GAS /exec>`, `allowOrigins:[<https origin of /ai>]`, `pollIntervalMs:20000`, `reconcileIntervalMs:900000`.
   Start with `"enabled": false`.
5. systemd: `cp prototype/ze-group/systemd/ze-group@.service ~/.config/systemd/user/`. Don't add a drop-in: production runs `~/.dotfiles` master.
   Run `systemctl --user daemon-reload && systemctl --user enable --now ze-group@production`.
   `/healthz` → `mode:"production", enabled:false`. In the journal, `grep -c xox` → 0.
6. 06 per room, with that room's collector stopped (`enabled:false`, or no watch for it):
   `migrate.mjs --dir <dataDir> --room <room> --channel <ch> --thread <ts> [--authors authors.json]` dry-run. Review the counts and `head_seq`.
   Then run the same with `--apply --snapshot-dir <dir>`. Keep the manifest path for rollback.
7. nginx (routing change): `location /ze-group/ { proxy_pass http://127.0.0.1:<port>/; proxy_buffering off; proxy_read_timeout 1h; }`.
   Run `nginx -t` before the reload. GAS (`ZE_GROUP_BASE_URL`) and the browser both use this https route. Each route keeps its own auth (HMAC / viewer token).
8. `enabled:true`, restart. GAS (05): `ZE_GROUP_ROOMS=<the one room>`, `ZE_GROUP_ENABLED=true`. New threads in that room call `watch`/`final`. The browser reads from ze.
   Run the read-only regression on production (Instinct A6/B3/B4/C6).
9. Observe that one room (head_seq, conflicts, `gas_notify_pending`, failures in the journal). Then compare UrlFetch with step 0
   on the same `urlfetch_stats` call for the same weekday/PT window. This is the success metric.
10. Stage the next room: add **one** room id to `allowRooms` and `ZE_GROUP_ROOMS` (and its channel to `allowChannels` if it is new).
    Run 06 for it (step 6), restart, observe, and repeat. Retire GAS scanning for a room only after 48 h clean.

## All rooms in the approved private group channel

After the one-room deployment and its verification, use the separate opt-in
`allowDynamicRooms: true` flag on ze. Do not use a wildcard for Slack channels.
A fresh signed GAS `POST /rooms/:id/watch` can register a new room after a complete
Slack read proves the matching root marker from the configured shared GAS bot.
Unknown room reads, unsigned registration, other channels, mismatched roots
and changed thread bindings remain denied. The successful watch registration
is durable in the private watches file; the root marker, not the viewer token,
grants admission into the configured channel. Disabling dynamic mode hides
dynamic rooms but preserves registrations for a later resume.

1. Enumerate current GAS roots in the approved channel using metadata only. Never
   revive tombstoned roots. For non-deleted existing rooms, verify the Slack root
   and backfill completely using step 6 while no watch for that room is running.
2. Upgrade ze, back up its private production config, set `allowDynamicRooms:true`
   and restart. Keep the existing explicit room/channel allowlists unchanged.
3. Ensure the GAS reader falls back to Slack while watch registration is pending.
   When the per-room registrations and reconciliation are verified, opt GAS in
   with `ZE_GROUP_ROOMS=*` on the existing deployment. New rooms then register
   during normal create; recent rooms created before the switch retry in scan.
4. Verify a new room receives a successful watch, correct viewer authorization,
   complete Slack/ze history, SSE, head/final callbacks, no pending notification.
   If a new room does not register, keep its current GAS reader, diagnose and
   roll back the feature flag rather than granting access to an unknown room.
5. The existing GAS `scanGroupMentions` continues to adopt direct Slack mentions
   and collect/relay responses from agent routes. It is not a redundant transport
   and must not be stopped as part of storage/read-path rollout.

## Rollback to the existing GAS route

Order: GAS flag → ze `enabled:false` → data (06 `--rollback`).

1. Primary: switch the GAS feature flag off (05), or remove the room from `ZE_GROUP_ROOMS`. GAS scanning resumes and browsers read through GAS again.
2. ze side: set `"enabled": false` and restart. Reads keep working. watch and final return 503, and nothing polls Slack. Or run `systemctl --user stop ze-group@<inst>`.
3. Data, only if a 06 `--apply` must be undone: **stop the watch/collector for that room first** (`enabled:false` or the service stopped).
   A running instance runs a full reconciliation at start and on its timer, which brings the ledger back to Slack's current state over the restored file.
   Then `migrate.mjs --dir <dataDir> --rollback <manifest>` restores the pre-apply snapshot byte for byte (sha256 verified).
- The JSONL files are append-only. Nothing in the GAS path is deleted by this service, so rollback needs no data restore on the GAS side.

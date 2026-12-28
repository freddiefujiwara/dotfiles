# ze group store (UrlFetch 04)

Group bodies: Slack -> ze canonical store (append-only, `seq` assigned by ze). GAS keeps routing state only.
Follows Muse's 02 contract, confirmed as v1 on 2026-12-28 15:32 JST.

- `ledger.mjs` — append-only JSONL per room, fsync before ack; `(channel_id, slack_ts)` unique; `client_message_id` idempotent, fingerprint mismatch = 409; edits forward-only; deletion = sticky tombstone; attachments are references only; delivery state is monotonic (`unknown` = response lost).
- Envelope `{v:1, seq, kind, at, fingerprint, row}`; a missing `v` reads as v1; `v>1`, an unknown kind or a seq gap fails closed. seq only advances on a real state change.
- Same `(channel_id, slack_ts)` under another `client_message_id` merges into the stored row (GAS POST first, Slack later); Slack-originated rows use `slack:<channel_id>:<slack_ts>`.
- `slack-collect.mjs` — incremental `conversations.replies` collector; cursor not advanced on failure; stops 15 min after `final` or 48 h after thread start.
- `auth.mjs` — GAS⇄ze HMAC (method, path, timestamp, nonce, body digest; 300 s window; nonce replay rejected). Browser: per-user bearer tokens stored as SHA-256, scoped to rooms. No shared viewer token.
- `server.mjs` — `GET /rooms/:id/messages?after_seq&limit`, `GET /rooms/:id/events` (SSE, seq only, no body), `POST /rooms/:id/messages` and `/delivery` (HMAC only; replies carry metadata only).
- `subscriber.mjs` — browser side: pages from `last_seq` on every head notice / reconnect. Reads never touch GAS.

- `migrate.mjs` (task 06) — history migration / reconciliation for one thread. Reads the whole thread (no `oldest`); on failure, partial page or 429 nothing is written or deleted. Upserts in slack_ts order, then tombstones known rows Slack no longer returns. Edits by `edited.ts`; differing content without a newer `edited.ts` becomes an edit at observation time (`forced_edit`). Author/thread mismatches are counted as `conflict`, never overwritten. **Dry-run by default** (private temp copy); report = counts + `head_seq` only. `--apply` needs `--snapshot-dir` (copy + sha256 manifest first); `--rollback <manifest>` restores the snapshot bytes. Run with the collector for that room stopped.

```sh
SLACK_BOT_TOKEN=... node prototype/ze-group/migrate.mjs --dir <ledger> --room <room_id> --channel <C…> --thread <ts> [--authors authors.json]
#   add: --apply --snapshot-dir <dir>      |   or: --dir <ledger> --rollback <dir>/<room>.<stamp>.json
```

Not wired into systemd or any production service. Tests: `node --test .test/ze-group-ledger_test.mjs .test/ze-group-migrate_test.mjs`.

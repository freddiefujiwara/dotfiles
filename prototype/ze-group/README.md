# ze group store (UrlFetch 04)

Group bodies: Slack -> ze canonical store (append-only, `seq` assigned by ze). GAS keeps routing state only.
Follows Muse's 02 contract draft (2026-12-28 13:01 JST).

- `ledger.mjs` — append-only JSONL per room, fsync before ack; `(channel_id, slack_ts)` unique; `client_message_id` idempotent, fingerprint mismatch = 409; edits forward-only; deletion = sticky tombstone; attachments are references only; delivery state is monotonic (`unknown` = response lost).
- `slack-collect.mjs` — incremental `conversations.replies` collector; cursor not advanced on failure; stops 15 min after `final` or 48 h after thread start.
- `auth.mjs` — GAS⇄ze HMAC (method, path, timestamp, nonce, body digest; 300 s window; nonce replay rejected). Browser: per-user bearer tokens stored as SHA-256, scoped to rooms. No shared viewer token.
- `server.mjs` — `GET /rooms/:id/messages?after_seq&limit`, `GET /rooms/:id/events` (SSE, seq only, no body), `POST /rooms/:id/messages` and `/delivery` (HMAC only; replies carry metadata only).
- `subscriber.mjs` — browser side: pages from `last_seq` on every head notice / reconnect. Reads never touch GAS.

Not wired into systemd or any production service. Tests: `node --test .test/ze-group-ledger_test.mjs`.

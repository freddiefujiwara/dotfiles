# Unified whiteboard delivery adapter — isolated staging

This is an executable HTTP/SSE delivery daemon, not a replacement for the
default legacy service. It is not enabled by setup, and the legacy server
source and files are not modified. Run it from a reviewed checkout only.
No production endpoint or board is configured by default.

## Canonical contract

Records are chronological (oldest to newest); the last record is latest,
or null when empty. A stable figure ID does not change when content changes.
No current/latest pointer is persisted in a manifest, record or receipt.
A read can expose computed `latestId`. The operation receipt and original
committed digest are durable and independent of later revisions.

All viewer requests use the staging view token (POST body `token`, GET
`?t=` for reading/SSE). Internal GAS authorization uses a separate stage
key, never a viewer-supplied credential. The stage client must use a complete
canonical operation rather than guess CAS state from a legacy request.

- `journal_read_view` and `read_view`: generation, sequence, digest, computed
  latestId, stable id/contentId, current board (or null), pending count,
  and optional transient selection notification. The former also includes
  chronological record metadata. `rev` is a compatibility delivery
  counter; the generation and sequence/digest are the concurrency contract.
- `history_list`: compatibility newest-first metadata and explicit
  `orderedIds` oldest-first; `history_get`: stable-ID lookup, content digest,
  version/order, and full board.
- `show_history`: authorized ephemeral display selection for connected
  clients; it does not commit, reorder, create, or alter latest. Missing IDs
  are rejected. A new connection sees latest, not a prior selection.
- `journal_apply`: full `op` as in the pinned journal model
  (`generation,opId,expectedSeq,expectedDigest,type,id` plus type-specific
  fields). Named `publish_view`, `write_view`, `insert_history`,
  `history_update`, and `delete_history` also accept `op` of their matching
  type. Legacy writes missing a full canonical operation are rejected:
  never manufacture a CAS base or silently use the old GAS write path.
- Successful write receipt includes the original `committedDigest` and
  original operation receipt even after later writes; `digest`, `seq` and
  `latestId` refer to the currently observed canonical head.
- SSE `journal_committed` contains the durable current head projection and
  receipt; `history_updated` carries the affected record or deletion.
  No notification before manifest fsync/rename/directory fsync. Retries
  of an already accepted operation do not emit a duplicate commit.
- Publish and insert append to the end of the same timeline. Edit changes
  content/version without moving order. Delete removes the record; deleting
  the tail exposes the preceding record, deleting all yields null. Only
  ordinary publish can evict, and only the explicitly selected oldest ID
  under the same snapshot CAS. Tombstones prevent reusing deleted IDs.

## Staging activation and migration

1. A separately reviewed and deployed GAS *staging* script must enforce its
   own stage script ID, exclusive authority generation, separate owner-private
   journal folder and dedicated internal key. The GAS properties are
   `UNIFIED_JOURNAL_ENABLED=true`, `UNIFIED_JOURNAL_ENV=staging`,
   `UNIFIED_JOURNAL_STAGING_SCRIPT_ID` (exact script ID),
   `UNIFIED_JOURNAL_GENERATION`, `UNIFIED_JOURNAL_KEY` and
   `UNIFIED_JOURNAL_FOLDER_ID`. Old GAS mutating handlers must
   reject under the active unified fence. Stop any competing writer for that
   same staging route; production remains on the old runtime.
2. Capture the **complete, consistent** legacy `board.json`, archived
   entries with original content and stable IDs, all tombstone generations,
   and drained old outboxes. An incomplete history list / subset of
   tombstones is not a usable snapshot. Archive records alone are insufficient
   if the current raw figure is unarchived.
3. In an isolated operator workflow call
   `prepareUnifiedMigration(input, normalize)` in
   `prepare-unified-migration.mjs`. It preserves stable IDs, edited content,
   legacy chronological order and tombstones. Supply explicit `confirmTail`
   including null for an empty timeline; admission of an unarchived raw
   figure also requires `admitRaw:true`. Tombstoned/ambiguous raw, conflicting
   IDs, over-capacity or incomplete data, and undrained queue all refuse.
   This helper is pure: it does not open legacy files or mutate anything.
   The result is the exact model `bootstrap` input.
4. Create an explicit owner-private real directory named
   `whiteboard-unified-*` and private regular JSON configuration file
   (mode 0600). The configuration fields are:

   - `mode`: exactly `staging-isolated`.
   - `generation`: dedicated 64-hex authority generation.
   - `key`: dedicated private journal key (never a view/post/restore key).
   - `viewToken`: distinct staging viewer credential.
   - `endpoint`: the explicitly verified staging Apps Script HTTPS
     deployment URL (`script.google.com/macros/s/.../exec`).
   - `directory`: absolute real path to the private data directory.
   - `listenPort`: private loopback port, 1024–65535.
   - `remoteTimeoutMs`: optional isolated staging only, integer 15000–90000;
     default 15000 unchanged. The same deadline covers the GAS POST and safe
     ContentService redirect GET. Set explicitly for a slow stage network;
     synthetic-local and all non-stage modes reject this override.
   - `bootstrap`: reviewed complete snapshot from step 3, only for explicit
     initial activation.

   Use private files, not command-line keys, logs or messages. Set up the
   separate staging reverse-proxy route only after verification. No default
   service or production properties are changed.

   First activation: `node .bin/whiteboard-unified-server.mjs /private/config.json --initialize`.
   Normal start: same command without `--initialize`; the daemon refuses a
   missing manifest unless initialization is explicitly selected. If a first
   initialization response was ambiguous, re-init only after proving no
   accepted local writes, with the exact same verified genesis (seq 0,
   no pending operations). Never initialize missing or lost live state by
   guessing. Existing manifests are always reopened/verified against the GAS
   confirmed generation/sequence/digest checkpoint, and remote rollback
   behind a durable acknowledgement is refused.

   The daemon creates and fsyncs a private `owner.json` on explicit initial
   activation, then claims that UUID for the generation in GAS. Never copy
   this owner file to another writer directory. Same-owner normal restart
   requires the remote claim to be intact and the same local manifest;
   different-owner claim is rejected. A clean normal stop or crash retains
   ownership, including when an unprojected operation is present.
   `node .bin/whiteboard-unified-server.mjs /private/config.json --release`
   is a separate operator action (no HTTP listener). It acquires the local
   lock and releases the same owner only if local head, GAS confirmed
   head and both empty pending queues agree exactly. An ambiguous release
   may be retried with the same owner/checkpoint; normal start cannot
   silently reacquire a released or missing claim. A new writable authority
   needs an explicitly reviewed new generation and complete verified state.

## Commit, recovery, and limitations

Local write acceptance does not wait for GAS. Local commits kick projection
immediately; an idle fallback scan runs every five seconds. A generation-scoped remote
owner claim and an exclusive local directory lock protect its writer. The manifest is checksummed and full command
replay validates every original receipt and digest on restart. An ambiguous
local failure stops writes. Pending operations are the durable journal suffix;
the writer sends one exact oldest operation and durably advances the cursor
only after original generation, receipt, digest acknowledgement. Remote
response loss replays the same operation. Local outbox is flushed before
speculative fallback FIFO recovery. GAS fallback is intent-only: it does not
become confirmed until the distributor durably applies the **exact** operation
and projects its receipt/digest. Any conflicting/stale head remains queued,
blocks further local unique operations and needs explicit resolution; never
rebase, skip, discard or create a second writer. A temporary GAS transport
failure does not erase accepted work. Backpressure and the 32 MiB private manifest size limit stop new writes
safely; no automatic compaction. GAS's own smaller manifest limit may
block projection; never discard queued local work to recover space.

The separate daemon recognizes an explicit synthetic-local test mode only
with `WHITEBOARD_UNIFIED_TEST=1`, loopback HTTP and private synthetic files.
The integration and migration tests do not use real credentials or data:

```sh
node --test .test/whiteboard-durable-writer_test.mjs .test/whiteboard-unified-migration_test.mjs .test/whiteboard-unified-server_test.mjs
```

Production cutover remains prohibited until the staging generations and
both adapters have passed a real, authorized stage run, remote claim, local lock and external high-water ownership are demonstrated, legacy writes
cannot race the cutover, and recovery/rollback is operator-proven. A local
manifest alone cannot prove freshness if the entire filesystem has been
rolled back after an accepted but not-yet-projected operation. Never use an
old file as writable state, auto-remove a crashed writer lock, or re-enable
legacy direct writes after unified acceptance. Such a recovery requires
an explicitly fenced new generation and independently verified journal.

A second, reproducible loopback cross-CIT runs the actual coordinated GAS
adapter's source in a VM with synthetic Drive/Properties and the executable
daemon. Its source pins must match the reviewed GAS checkout; no external
network or real keys are used.

```sh
WHITEBOARD_GAS_ADAPTER_CHECKOUT=/path/to/whiteboard-gas node --test prototype/whiteboard/unified-gas-cross_test.mjs
```

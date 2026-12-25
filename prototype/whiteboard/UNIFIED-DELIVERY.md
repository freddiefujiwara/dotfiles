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

## Production preparation: synthetic dry-run, not activation

`whiteboard-cutover-dry-run.mjs` makes the existing pure migration converter
practical to rehearse. It is not an exporter or a cutover command. It accepts
only an explicitly supplied private regular JSON file owned by the current
user, absolute non-symlink path, `mode: "synthetic-dry-run"`. It reads that
file only, writes no files, opens no network connection, takes no lock, reads
no credentials, and cannot start any server. The report contains record
IDs/content IDs/order and digests, not board contents or tombstone markers.
Use synthetic data only. Production remains refused by the daemon.

- `--preview /absolute/private-synthetic-preview.json`: exact fields
  `mode, snapshot`. The snapshot is the existing migration helper input:
  complete legacy raw board/revision, exact newest-first archive records
  with full canonical edited contents, all tombstone markers, empty pending
  history outbox, proposed generation, explicit `confirmTail` (including
  null), optional `admitRaw:true` only when appropriate.
- `--verify /absolute/private-synthetic-proof.json`: exact fields
  `mode, snapshot, repeatedSnapshot, target, fence, anchor, externalCheckpoint, distributorCheckpoint`. Both independently
  supplied complete captures must produce the same exact capture digest and
  canonical genesis. No re-ranking, eviction or tombstone revival is allowed.
- `target`: `generation, owner, scriptId, deploymentId, legacyDirectory,
  directory, legacyStorageIds, folderId, legacyKeyFingerprints,
  journalKeyFingerprint, configMode, directoryMode`. These are synthetic
  declarations, not actual secrets. The owner is a UUID, IDs and fingerprints
  are exact, the unified directory is separate (no nesting in either
  direction), config mode is "0600", directory mode is "0700", and the
  journal folder and key fingerprint must differ from every legacy one.
- `fence`: `phase:"fenced", generation, owner, scriptId, deploymentId,
  claimedOwner:<same owner>, legacyIngressClosed:true, legacyWriterStopped:true, mutationFenceInstalled:true, legacyInFlight:0,
  legacyHistoryOutbox:0, legacyFallbackPending:0, legacyClientDrafts:0, unifiedPending:0`.
  Any different generation/owner/endpoint, open ingress, running old writer
  or unsettled action fails closed.
- `anchor`: `generation, owner, scriptId, deploymentId, captureDigest,
  seq:0, digest`; both digests must match the computed full legacy capture
  and canonical genesis. Obtain them in a separate preview rehearsal.
  Both independent checkpoint objects must each match
  `{generation,owner,seq:0,digest}`. This does not prove a live external checkpoint.
  The report also derives an immutable compatibility revision base from
  the maximum legacy raw revision and record order (at least 1). It refuses
  if the next monotonic compatibility revision would exceed 13 digits.

All successful synthetic reports still say `activationAllowed:false`.
These values are rehearsal evidence, not proof that a real writer is stopped,
that a real property or file is private, that the remote claim is exclusive,
or that an external high-water checkpoint is authentic.

The report computes the concrete initial GAS manifest character count and
local checksummed manifest UTF-8 byte count, plus the serialized
`journal_init` request character count using a representative 64-character
key (never a real key). It identifies snapshots above the 220,000-character
GAS request ceiling; those need a separately reviewed owner-private Drive
bootstrap file with exact digest/seal, or a bounded chunk-and-seal protocol.
A bootstrap above GAS's 8 MiB character ceiling or the local 32 MiB byte
ceiling is refused by verification, not silently trimmed. Initial capacity
is not long-term capacity: receipts, tombstones and immutable GAS revisions
grow until an explicitly reviewed retention/checkpoint policy exists.

Future real cutover needs separately authorized, independently verified
production proof: legacy ingress closed and old daemon drained/stopped,
all old GAS writers rechecked under ScriptLock (including any previously
deployed endpoint), no pending old actions or unreported device drafts,
exact full capture twice, exclusive generation-scoped remote owner claim
and external high-water anchor, private distinct storage/keys verified from
actual authorized resources, verified bootstrap transport, compatibility
readers/authentication/producer migration, and explicit operator approval.
Never convert this synthetic result into a production config or bypass the
runtime stage fence; a future production-admission implementation needs
its own test and review. This rehearsal does not alter the legacy service
or the existing staging runtime.

## Large isolated bootstrap transfer

The explicit `--initialize` command now checks a complete validated
bootstrap's prospective GAS manifest (8 MiB characters) and local checksum
manifest (32 MiB UTF-8 bytes) **before** acquiring a remote owner claim.
It uses the exact full serialized JSON request, including the private
credential supplied by the existing config, to decide whether
`journal_init` fits the 220,000-character GAS request ceiling. Small
bootstraps retain that existing route. No credential is printed or written
by the transfer planner.

A larger bootstrap uses the coordinated isolated-stage adapter's
`journal_bootstrap_begin` / `journal_bootstrap_chunk` /
`journal_bootstrap_seal` operations. The complete canonical snapshot is
serialized once and split into nonempty chunks of at most 60,000 UTF-16
code units, without separating surrogate pairs. Each exact RPC body must
fit the original request ceiling. The initial owner, generation, canonical
genesis digest, total character count, chunk count and contiguous index are
bound throughout. The destination records each chunk and index immutably,
without creating a canonical manifest before seal. No legacy data is
silently discarded to fit, and the new mode is not available for production.

An ambiguous begin, chunk or seal response refuses startup. Re-run the
same explicit `--initialize` command, with the same **unchanged** private
snapshot/config/directory and durable owner; never reset the remote
reservation, change owner, or substitute a smaller snapshot. The begin
response returns a validated prefix count. The driver verifies every
already accepted chunk through exact duplicate replay before sending the
remainder, refusing inconsistent acknowledgement, generation, digest or
byte count. Seal must return the exact verified genesis and owner, no
pending operations or conflict, followed by the daemon's independent
authenticated `journal_read` equality check. Only then can the local
manifest be created and the HTTP listener open. A lost seal response can be
resolved on restart by verifying that exact confirmed genesis. A normal
restart without `--initialize` never starts or resumes a bootstrap.

There is no automatic abort, cleanup, or secondary writer. Retain staging
reservation files and immutable revisions; any different-snapshot recovery
requires a separately authorized operator decision. Real large staging
transfer latency and quota/retention still need explicitly authorized
verification, separate from the synthetic tests.

The paired cross-CIT pins the reviewed GAS code from the chunked-bootstrap
adapter. It executes that source only in a synthetic VM with private
in-memory Drive/Properties and loopback HTTP: a 16-record image-rich
fixture larger than 564,443 bytes, lost responses at begin/chunk/seal,
no local state or listener before exact remote seal, and same-owner restart.
No real GAS data, credential, configuration or production mode is used.

```sh
node --test .test/whiteboard-chunked-bootstrap_test.mjs
WHITEBOARD_GAS_ADAPTER_CHECKOUT=/path/to/whiteboard-gas node --test prototype/whiteboard/unified-gas-cross_test.mjs
```

## Executable cutover rehearsal (synthetic loopback only)

This opt-in mode tests a future production-admission contract without
authorizing production. The default legacy service and ordinary isolated
stage retain their existing behavior. The executable still refuses
`mode:"production"` even if supplied a plausible proof. Rehearsal requires
all of these, with **synthetic data only**:

- Config `mode:"synthetic-cutover-rehearsal"` and both environment values
  `WHITEBOARD_UNIFIED_TEST=1`, `WHITEBOARD_UNIFIED_CUTOVER_REHEARSAL=1`.
- Explicit HTTP loopback GAS VM endpoint, no userinfo/query/fragment, private
  config and private real temporary directory whose name starts with
  `whiteboard-unified-cutover-rehearsal-`. There is no actual production
  network or deployment configuration. The rehearsal owns no old service.
- `cutoverProof` config with exact fields `expectedOwner, proofDigest,
  legacyCaptureDigest, genesisDigest, legacyRevisionBase, writerDirectoryDigest`.
  These are independently supplied synthetic expectations, not permission.
  The directory digest is SHA-256 of the UTF-8 JSON serialization of
  `{generation,owner,directory}` in that field order, where directory is the
  verified canonical absolute local path. The management proof pins it;
  copying the same owner/config to another local directory cannot start
  a second daemon. The same directory retains its exclusive writer lock.

The management endpoint `journal_cutover_read` uses the existing private
internal key, generation, and preclaimed exact owner; the daemon supplies no
legacy-completion flags. Management's immutable proof and lock-protected
phase transition are a separate operator action. Its response must be
exactly the agreed `staging-cutover-rehearsal` mode,
`activationAllowed:false`, expected phase/generation/owner/claimedOwner,
all pinned digests, revision base, ten completion and isolation flags true,
all five queue counts zero at cutover, and independently consistent
external and distributor genesis checkpoints. The legacy tombstones,
legacy queues, old deployment fences and device drafts each need their
own positive evidence; unknown is not empty. The code never acquires
or changes the rehearsal owner claim itself.

1. Operator establishes the synthetic management proof and exact preclaim,
   then moves legacy → prepared → fenced through the coordinated management
   CAS. A legacy/prepared proof cannot initialize or serve.
2. Run the explicit `--initialize` command while **fenced**. The exact
   pinned genesis must match the planned snapshot (direct or chunked).
   On verified remote seal/readback, create the local durable manifest
   with matching genesis and anchor under its file lock. Recheck phase,
   proof, owner and full readback, close the writer, and exit successfully
   **without opening an HTTP/SSE listener**. No automatic activation.
3. A normal start while fenced, including with the same local manifest,
   must fail. The operator tests the exact prepared state, then separately
   moves fenced → active with the trusted management CAS. Only an
   **active** proof permits a normal restart without `--initialize`.
   It rechecks proof and directory-bound owner, verifies the remote
   canonical head/ack anchor and the persisted genesis under the local
   file lock, and rechecks the proof again before opening the listener.
4. Existing stage daemon mode must reject the distinct rehearsal
   `journal_read`/bootstrap response even if pointed at this owner and
   manifest. No old direct write, silent legacy fallback, or automatic
   release/handoff is allowed. The coordinated GAS active compatibility
   readers serve confirmed canonical data; a corrupt proof refuses rather
   than loading an old current board.

A proof supplied by a synthetic VM cannot establish actual operational
facts, external high-water integrity, or authority. Production remains
disabled. Actual rollout requires independent trusted evidence of every
old writer stopped/endpoint fenced, complete real tombstones, all local
queues/device drafts, and the verified migration snapshot. An independent
durable high-water witness must also prevent rollback of locally accepted
but not-yet-projected operations across filesystem/machine restoration;
matching a GAS genesis checkpoint is not that guarantee. No production
activation or new authority generation is permitted by rehearsal.

# Unified whiteboard delivery adapter

The active production design is the explicit two-system distributor/GAS
path described below. No production endpoint or board is configured by
default. The legacy server is retired: its old executable entrypoint now exits
unconditionally before reading configuration or opening a socket. The old
queue implementation is removed. Installing the stub replaces older copied
executables without modifying the old private data or backup. A live process
from an older checkout must remain stopped; existing installed copies must
be replaced through a separately approved deployment of the repository.
Earlier isolated-stage and witness sections are historical regression and
migration documentation, not current deployment instructions. They describe
older commits where an old writer still existed; those operational paths
are no longer available from the current checkout.

Run the unified daemon from a full reviewed checkout. Its canonical board
normalization is shared with the migration dry-run in
`prototype/whiteboard/normalize-board.mjs`. Any future cross-repository
sparse-checkout pin of this revision or later must include that module
alongside the other `prototype/whiteboard/*.mjs` runtime dependencies
and `prototype/whiteboard/vendor/board-json-1.0.1/` validator modules.
Schema 1 preserves its original normalization and content hash bytes.
Schema 2 uses the pinned Board JSON 1.0.1 validator, including shapes and
declarative animation. Its normalized JSON must be byte-identical to GAS.
The existing HTTP request size limit, authorization, CAS and witness checks
remain unchanged; the package validator does not expand transport limits.
Historical pins of older commits do not need to change: those commits
still contain the old server and their exact checksums. On a future pin update,
remove legacy executable/hash requirements and source-slicing of its validator;
use the shared normalization module and update sparse paths/checksums together.
Old-protocol CITs should either remain explicitly historical or be replaced with
canonical journal and retired-entrypoint tests; do not point them at the stub as
though it still served old HTTP. The live service continues to run the
unified entrypoint from the repository checkout.

Local tests (synthetic loopback only, no account required):

```sh
node --test .test/whiteboard-*_test.mjs
python3 .test/whiteboard-server_test.py
python3 .test/whiteboard-unified-server_test.py
```

The Python tests cover rejection at the retired entrypoint without archive
mutation, and the unified distributor's authenticated HTTP/API, canonical projection, orientation,
stable-ID edit, delete/tombstone, and durable restart. The ordinary
repository test runner runs both.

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

## Production safety preparation: transport capability, legacy freeze, witness

This change does **not** enable production unified authority. The default
legacy service continues to serve and write as before when no freeze is
present. Existing isolated-stage configurations remain compatible. There is
no automatic data migration, endpoint switch, remote key lookup, new
production listener or deployment.

### Authenticated discovery

The shared viewer authorization currently identifies a board viewer role,
not an individual Google account. An operator must separately provision one
opaque 64-hex scope for that role, with the same value in the old distributor
environment `WHITEBOARD_TRANSPORT_SCOPE`, isolated/unified config
`transportScope` and GAS property `TRANSPORT_SCOPE`. It is not a credential
or a hash of a refreshable token; it remains stable through credential
rotation. A different role/board requires a distinct scope. Old drafts with
an unknown scope, a different scope or a different generation cannot be
automatically replayed under a new authority. Per-person identity would
require a separate trusted credential contract, not a client-provided ID.

An authenticated viewer POST `{action:"transport_mode",token:<existing view token>}`
returns exactly `{ok:true,mode:"legacy"|"frozen"|"unified",generation,scope}`;
generation is null for legacy/frozen and the verified 64-hex generation for
unified. A missing/invalid scope is explicitly refused. Unauthorized callers
cannot discover scope/mode; this route never posts, edits, selects a figure,
acknowledges a pending write or attempts a fallback. Unknown action, timeout,
invalid response or different scope/generation is not legacy permission.
Prepare both distribution and GAS capabilities before activating a dependent
frontend. If the old and new authorities disagree, the frontend must hold
writes, not choose the more permissive answer.

When the already isolated unified daemon has explicit `transportScope`,
all other POSTs require the exact `generation` alongside the viewer token,
and GET/SSE requires `g=<generation>` alongside the existing `t`. Shared
selection acknowledgements/events and history invalidations carry the
generation; the initial read with no display cursor still selects the
latest ordered tail, not a prior ephemeral shared selection. A separate
individual-URL view remains local. The old staging wire without scope is
unchanged. A real production-unified transport is not made reachable by
this capability or by supplying a scope.

### Legacy write fence

The legacy server observes an operator-provisioned marker
`~/.local/share/whiteboard/legacy-write-fence` or the explicit
`WHITEBOARD_LEGACY_WRITE_FROZEN` environment setting (any presence, even an
invalid/empty value, means freeze). The daemon does not create, remove or
interpret marker content. Once the process observes the marker or a
non-ENOENT error reading its metadata, it latches frozen until exit.
Frozen mode still permits authorized reads, but rejects all old publish,
edit, delete, insert, restore/admission and display mutations, including
an asynchronous edit that has reached its archive read but not yet entered
the local queue. The central old GAS mutation path refuses new calls while
frozen; a durable queued edit is retained, not discarded as an auth
rejection. The old queue starts only once the old fixed loopback port is
successfully owned, so a losing startup cannot project queued writes
before finding that port occupied.

This local guard is **not** evidence that an actual old process has stopped
or that all old access paths have been closed. A previously issued GAS
request may still be in flight; the real operator must close ingress,
drain and verify all old operations and queues, fence all GAS deployments
under their write lock, install the persistent local marker, stop old
writers, verify exact state, and retain that marker. Never infer that an
unknown remote queue, tombstone set or offline device draft is empty.
Do not remove the marker or re-enable a previous legacy writer after new
authority acceptance. A filesystem rollback or manually removed marker
cannot substitute for independent external ownership/stop evidence.

### Independent signed witness contract (verification only)

`production-witness.mjs` implements actual RSA-SHA256 signature validation
and a bounded challenge HTTP client. It is not wired to production daemon
startup or to user-facing writes. The external witness must be independently
operated, authenticate the writer (a separate private client authorization),
verify actual exclusive ownership/legacy stop/complete data evidence, and
keep its own durable high-water checkpoint. Trust material (RSA public JWK
and its fingerprint, endpoint and dedicated client authority) is provisioned
out of band by an authorized operator; never adopt a key or endpoint from
the witness's response or from a browser. This code does not deploy or
prove the external witness's independent infrastructure.

The compact RS256 JWS has exact header
`{alg:"RS256",typ:"whiteboard-witness+jws",kid}`; kid is hex SHA-256 of
UTF-8 JSON serialization of `{e,kty:"RSA",n}`. JWK is public RSA only,
canonical base64url modulus/exponent, e=AQAB, 2048–4096 bits. The verifier
checks signature, canonical base64url and compact JSON, exact fields, the
independently pinned key, a fresh one-use 64-hex challenge nonce, epoch-ms
iat/exp of at most 60 seconds, exact local expected scope/generation/owner,
host/directory/proof digests, canonical history genesis and checkpoint.
A cutover-admission assertion additionally requires all nine signed
exclusive ownership, independently witnessed high-water, legacy stop/fence
and complete-data flags true, five unsettled queue counts exactly zero,
the exact legacy capture digest/revision base, and fenced or active phase.
A caller cannot make its own booleans into an authorization.

The external request carries the nonce, challenge issue time,
purpose/expected identity and checkpoint, not the completion booleans.
The future HTTPS witness client refuses obvious loopback hostnames; the
operator still verifies its physical independence separately. The client accepts the exact already authenticated GAS-issued challenge for
a subsequent one-use GAS admission; or generates a cryptographically random
nonce for its own independent observation. It requires the exact successful
signed response, refuses redirect, bounds response length and times out;
an ambiguous response is not success. A separate future `attest_commit`
assertion binds the same identity, exact previous and next monotonic
checkpoints plus immutable opId. Its witness must persist a compare-and-
swap high-water before signing and support exact replay after a lost reply,
never sign a caller's checkpoint without checking its own durable state.

The real production writer cannot be enabled until every accepted local
commit has an independently verified witness acknowledgement before HTTP
acceptance, SSE, read visibility or any other claim of commitment. If a
witness acknowledgement is ambiguous, preserve the exact operation and
stop new writes until reconciled. Existing isolated stage intentionally
retains its asynchronous behavior. The current code verifies the contract
and a synthetic independent CAS only; it does not alter the actual writer's
notification/read/receipt boundary or supply a real witness. Even a valid
signed attestation returns `activationAllowed:false`. GAS's corresponding
one-use authenticated admission also remains frozen.

The paired synthetic cross-CIT exercises the exact reviewed GAS source in
a VM, its genuine signed challenge and one-use consumption, a real local
RSA signing witness, the actual distribution daemon's authenticated
generation-bound discovery, and old mutation refusal. It never accesses
or activates any real production system.

### Independent commit visibility boundary (synthetic only)

`witnessed-writer.mjs` wraps the durable writer without exposing its raw
manifest, status, receipts or notification callback. It is explicitly
synthetic-only (loopback witness and private temporary writer); neither
legacy nor isolated staging service imports it. Production stays disabled.
The independently deployed witness, its real durable ownership/high-water
store, and the GAS production verified projection gate remain prerequisites.

The existing `attest_commit` compare-and-swap contract advances the external
checkpoint only for an exact previous checkpoint and a single new seq/digest
and immutable opId. An exact duplicate may be signed only if it is still
the CURRENT checkpoint with the same original operation and bound identity.
A stale duplicate must not produce a current success proof.

Add a read-only `attest_checkpoint` action (JWS purpose `checkpoint-read`).
It takes exactly the same identity fields and fresh nonce/issuedAt plus the
candidate `checkpoint:{seq,digest}` (no opId/previous). It must validate
authentication, pinned owner/generation/host/directory/proof identity and
compare the candidate with the independently persisted CURRENT high-water,
under the same lock/transaction as commit CAS. Nothing is advanced by this
read. A mismatch must fail; do not sign the caller-provided candidate
blindly. All signatures use the existing canonical RS256 JWS contract.
The read proof after CAS prevents a stale duplicate reply from opening
visibility. Nonces are fresh and verification is exact and bounded.

Order:
1. Validate local manifest and immutable genesis by replay; reconcile its
   head against an independently signed current checkpoint before serving.
2. Accept at most one new local commit while the boundary is ready. Fsync
   manifest and directory before sending the witness request. While the
   request or a reconciliation is in flight, block reads, apply, and GAS
   outbox delivery; no success or notification is emitted.
3. Validate signed commit ACK and fresh signed current checkpoint; only
   then return the operation result, emit SSE and permit reads and outbox.
   Failed/ambiguous transport, invalid signature or mismatched proof blocks
   all of these. Never undo an accepted commit or switch to legacy.
4. On restart or explicit reconcile, first try to prove the local head.
   If it does not prove current, try only the immediately preceding exact
   checkpoint. If that is current, replay the original durable last op,
   require commit ACK and current proof; if neither matches, stop. No
   scanning older history, rollback, reinitialization or new mutation.
   A local rollback behind the external high-water cannot prove either
   candidate. Local persistence uncertainty also stops the writer until
   reviewed restart. The existing exclusive lock is never silently stolen.
5. Recovery exposes the verified snapshot on new reads, not a duplicate SSE
   operation. A future real endpoint must reconnect/refresh subscribers
   after recovery, keep the busy gate on every HTTP/SSE/read/projection route,
   use only the wrapped writer, persist independent ownership and attest
   host/queue/legacy stops. Existing stage behavior remains unchanged.

Tests use an independent synthetic loopback RSA signer with its own CAS
state and actual HTTP/SSE transport, including response loss before/after
external acceptance, restart, invalid signatures, local rename ambiguity,
external high-water ahead of local state and blocked outbox. The fixture
is not a deployed independent durable witness, and its in-memory store is
not evidence for production activation.

**Integration checklist (next independent synthetic daemon change):**
Inject exactly one writer facade inside unified daemon `start` only for a
new explicit synthetic mode, retaining existing default/staging paths and
their settings. Open it after stage claim and immutable bootstrap, with
both the pinned genesis and the verified GAS projection anchor (including
acknowledged sequence rollback protection); do not allow the facade's
synthetic genesis anchor alone to replace the GAS anchor. Refuse startup
listener before reconciliation. Both normal POST and fallback FIFO replay
must await the same async `apply`; no direct raw writer access. All public
GET snapshots, authenticated POST reads, history selection and initial SSE
must check availability before accessing any data; reply unavailable/frozen
without switching transport. Close or refresh live subscribers on uncertain
commit and reconnect with a verified snapshot. The notification callback
receives the verified result and matching state as its arguments (do not
reenter a busy facade to obtain them). The receipt lookup is also gated.
No public action may inspect an unwitnessed journal. Existing normal stage
concurrency and exact retry behavior need dedicated regression tests.

**Projection proof requirement:** GAS may lag multiple witnessed operations.
A fresh CURRENT checkpoint signature cannot prove an old operation's
exact acceptance, and a short-lived commit ACK may expire before delivery.
For production, an independently administered witness must durably retain
its exact accepted CAS rows and attest a requested original row (previous
checkpoint, checkpoint, immutable opId and bound identity) using a fresh
GAS-issued challenge. A separate `attest_projection` read-only purpose is
required; it proves the row belongs to the accepted chain without advancing
high-water and must refuse non-members or changed receipt digests. GAS must
verify that proof with its own pinned public key, one-use nonce and exact
projection CAS under its lock, then advance its own confirmed snapshot.
This contract is not yet implemented or authorized in actual GAS; ordinary
staging projection remains unchanged. In particular, successful synthetic
commit tests cannot be interpreted as safe production GAS projection.

The actual daemon now has an executable **synthetic-witnessed** fixture
mode, gated by both `WHITEBOARD_UNIFIED_TEST=1` and
`WHITEBOARD_UNIFIED_WITNESS_TEST=1`, distinct loopback GAS and witness
origins, exact configured owner/generation/scope/genesis/canonical directory
proof, and private temporary `whiteboard-unified-witness-*` directory.
Ordinary staging cannot open that directory. Startup rejects an unchecked
head and verifies the actual GAS anchor, including acknowledged rollback.
The singleton facade is used by normal and fallback applies, receipt reads
and outbox delivery. While the witness is uncertain, HTTP reads/new SSE
subscriptions return 503, authenticated mode is frozen, and existing
subscribers receive no unverified commit. Failed operations disconnect
existing SSE clients; exact reconciliation permits new snapshot reads and
recovery. Once witnessed, reads remain available during a GAS projection
attempt; mutations remain serialized during that attempt, so no raw writer
race is introduced. Production and legacy mode are not enabled here.

New integration tests launch the actual Node daemon against independent
loopback RSA witness and synthetic GAS projection, test real HTTP/SSE and
fallback, then run it against pinned actual GAS doPost code in a synthetic
VM. These fixtures do not implement independent production witness durable
storage or the production GAS projection proof described above.

### Durable independent authority and signed GAS projection (synthetic only)

The new local authority is an explicitly separate private temporary
`whiteboard-witness-authority-*` directory, an exclusive non-stealable
lock, immutable identity/genesis/key pin and a durable accepted CAS chain.
It listens only on a random loopback port, requires a dedicated synthetic
Bearer credential, verifies canonical bounded requests, and never accepts
production mode or loads actual credentials. Each accepted row contains
exact previous/checkpoint/opId; persist the signed manifest using fsync,
atomic rename and parent fsync BEFORE signing the operation ACK. Its manifest
is checksum- and RSA-signature-protected, and every row is replay-validated
on restart. An independently supplied minimum checkpoint is mandatory on
reopen; a stale signed snapshot behind that checkpoint is rejected. A failed
or ambiguous fsync/rename stops all signing until explicit reviewed restart.
No silent initialization, key replacement, lock theft, or state truncation.

The synthetic authority's three distinct proof types use common exact
identity and signed fresh nonce:
- `attest_commit`: advance exact one-step CAS, or confirm exact duplicate
  only while it remains current. No stale commit assertion.
- `attest_checkpoint`: read-only exact CURRENT high-water assertion.
- `attest_projection`: read-only exact historical accepted row membership,
  purpose `projection`; no advancement of high-water, including for a row
  older than the current head. CAS checkpoint digest binds the canonical
  operation/receipt; GAS independently recomputes that exact receipt.

The new daemon mode `synthetic-witnessed-projection` is separate from the
earlier synthetic witness fixture. It requires the existing test flags,
distinct local origins, a private `whiteboard-unified-witness-projection-*`
directory and exact pinned identity/genesis. Its remote mode must be
`staging-synthetic-witnessed`; no fallback to ordinary staging. An authenticated read-only journal_projection_probe must first attest the exact dedicated mode, owner, generation and genesis before any local owner file or remote claim is created. Independent
genesis proof then precedes exact GAS owner claim and bootstrap. Each projection
uses a fresh GAS `journal_projection_challenge` for the exact durable row,
verifies the challenge fields, obtains independent historical membership
attestation, then sends the original row plus signed proof to GAS. Lost ACK
retries obtain a fresh challenge for that exact row, never a new op. Normal
staging/legacy routes remain unchanged.

Three-component synthetic integration executes the actual daemon, separate
durable RSA loopback authority, and pinned actual GAS code in a VM with mock
private properties/Drive/lock. It verifies two independently witnessed
commits while GAS is deliberately unavailable; historical membership for
the first while current high-water is the second; wrong-row and malformed
signature refusal; exact daemon and authority restart; lost GAS projection
ACK and fresh-challenge retry; final exact confirmed seq and local acked seq,
with no duplicate authority operation.

This remains a local demonstrator. A real independent service requires
separate administrative/storage/key failure domains, exclusive owner/host
witnessing, trusted anti-rollback minimum/high-water retained outside the
writer AND authority's own filesystem, monitored backup/quorum/recovery,
rotation/revocation procedure, authenticated transport, and capacity
planning. A signed local manifest alone cannot detect restoration of an
older valid signed manifest; the trusted external anchor cannot be supplied
from that same potentially rolled-back file. No actual production
deployment, key creation, configuration, migration or activation occurs.

## Two-system asynchronous production path (explicit, off by default)

The selected production design uses the existing distributor and GAS only.
Local durability precedes immediate SSE; GAS receives the same exact FIFO
asynchronously. No third witness service, signed per-operation checkpoint,
new paid service or synchronous GAS acknowledgement is required. If the
local storage is destroyed or restored to an old snapshot before GAS has
acknowledged an operation, loss or undetected rollback of the unreplicated
operation remains possible. The witnessed synthetic/attestation paths above
remain separate; the two-system policy is not an independent high-water proof.

This is not an instruction to switch a running system. Production separately
requires operator approval, actual isolated verification and checked backups.
The new runtime requires `mode: "production-two-system"`,
`WHITEBOARD_UNIFIED_TWO_SYSTEM_PRODUCTION=1` (no test flag), the exact GAS
HTTPS `/macros/s/<deploymentId>/exec` URL and a private, separate
`whiteboard-unified-production-*` directory not directly in the temporary
root. The `cutoverProof` extends the existing config with the exact
`policy: "two-system-async"`, `scope`, `scriptId`, `deploymentId` and matching
GAS management proof; unknown/mixed proof modes are refused. Existing staging
settings do not enable this. The GAS timeout may be explicitly 15–90 seconds;
one redirect follows without forwarding the credentials. Never set a new
mode on a currently running legacy writer or reuse its directory.

1. Close old write ingress, stop/drain the old writer, resolve all pending
   local, GAS and browser drafts. Verify every still-deployed old GAS URL
   rejects writes (archive old deployments that do not enforce the fence).
   Do not rely on merely setting a proof flag or on getService().getUrl()
   alone as evidence that all old versions are disabled. Keep legacy storage
   and an operator-verified recoverable backup. Capture complete history,
   raw board and tombstones twice; both must agree exactly.
2. Use the existing one-time phase workflow with an owner-private GAS folder
   and new distinct secret. GAS checks the exact approved script ID and
   deployed URL; distributor config pins the same ID, URL, scope, owner,
   directory and proof digest. The proof compares `gasCheckpoint` with
   `distributorCheckpoint` (genesis, seq 0), not `externalCheckpoint`.
3. Advance legacy → prepared → fenced only after the actual checks. Run
   initialization in a separately approved operation; this creates the
   verified GAS and local genesis but exits before opening HTTP/SSE. Read
   back both **actual** heads and all IDs/order/tombstones before operator
   transition fenced → active. Start the distributor, verify authenticated
   transport scope/generation on both, then reopen front ingress.
4. On restart, the Linux kernel flock in the new directory permits only
   one writer and releases on process exit/power loss. The persistent lock
   inode prevents an older wx-based binary starting in that directory;
   an unrecognized old/empty lock is refused rather than removed. Existing
   old-mode lock semantics are unchanged. Retain the persistent lock file.
   Ordinary compatible GAS drafts replay in FIFO; conflicting drafts remain
   preserved and stop new unique writes until resolved. No automatic legacy
   rollback after accepting unified operations, and no automatic deletion
   of old data. If a cutover must be abandoned before the first unified write,
   obtain separate approval and verify that both sides and all drafts remain
   at agreed genesis before reverting the fence.

The `synthetic-production-two-system` variant is an explicitly test-only
loopback fixture, never accepted with a real endpoint. Production URL and
flag validation is unit tested with mocked fetch only. Actual production
settings and data are not exercised by the local suite. Before activation,
run the approved isolated real environment test and verify that the actual
GAS service URL matches the expected deployment (Apps Script [Service.getUrl](https://developers.google.com/apps-script/reference/script/service#getUrl())).

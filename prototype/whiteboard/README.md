# Phase 3: isolated distributor writer reference (historical)

The current production design and retired legacy entrypoint are described in
[UNIFIED-DELIVERY.md](UNIFIED-DELIVERY.md). The phase notes below describe the
original prototype, not an instruction to reopen legacy authority.

The explicit isolated staging daemon now reuses the durable writer; see
[UNIFIED-DELIVERY.md](UNIFIED-DELIVERY.md). The legacy service remains unchanged.

Not a deployment, runtime entry point, or migration. The existing
whiteboard server, config, keys, network endpoints and GAS are untouched.
The only permitted files are the fixed synthetic manifest/lock/temp names in
an explicit private `whiteboard-writer-*` directory directly under the
system temporary directory. Tests construct and remove those directories.
Callbacks represent SSE notification and a purely synthetic GAS projection.

## Contract ownership

`unified-journal.mjs` is a byte-for-byte pin of the coordinated GAS
ordered-tail reference model (the candidate update based on GAS merge #33,
`prototype/unified-journal.mjs`). Its exact source digest is enforced by
the local pin test: SHA-256
`cfc799fb7cf13250103a98be8e745ee9e1f11abc87abeb02da8448ab34de14af`.
The upstream GAS repository owns the transition contract; the distributor
prototype owns local durability and projection transport. The checksum test
prevents accidental drift; future changes require an explicit reviewed pin
update with matching contract tests. There is no runtime remote import, CI
network checkout or extra dependency. Tests use the canonical normalization library, with a golden legacy JSON
shape test, not the running server or any secrets.

## Commit and projection

The only chronological authority is the record sequence, ordered from
oldest to newest by `order` (ID descending on equal legacy order). Latest
is the tail (`records.at(-1)?.id ?? null`), derived for read responses
such as `writer.status().latestId`, never separately persisted in the
manifest, snapshot, receipt or acknowledgement. Publish and insert append
to the tail; editing preserves order; deleting the tail exposes the
previous remaining record, and deleting the final record yields an empty
timeline and null. Only explicit ordinary-publish oldest-ID eviction
under the same snapshot CAS can remove the oldest record.

A local manifest packet contains an immutable genesis, head, full ordered
operation journal (command, receipt, committed digest), and acknowledged
projection sequence. The packet digest detects accidental corruption; on
open the model replays each command and verifies every receipt, head digest
and order. One writer process acquires an exclusive lock. Each accepted
operation first writes a private temporary file, fsyncs it, atomically renames
within the same local filesystem, and fsyncs the parent directory. Only then
does it notify and return success. A notification error cannot undo a commit.
An ambiguous persistence error stops the writer rather than risking
speculative retry. Reopening verifies the packet, replays it, checks an
independently trusted anchor and syncs the observed file before accepting
new work. A reconnect would read the durable head, not rely on a missed
notification. The local unit faults cover before rename, after rename and
after directory sync; this does not prove power-loss semantics on every
filesystem.

Outbox is the journal suffix after acknowledged sequence, not a separate
file that could disagree with the ordered history. Only one projection send
may be in flight; append can proceed while the send awaits. Advance the
cursor durably only upon the exact generation, original receipt, and
original committed digest from GAS. Delivery errors, ambiguous or mismatched
acknowledgements leave the operation queued. In particular, a duplicate
reply from GAS may also contain a later snapshot: GAS must return the
original operation digest (persisted as part of its receipt/journal), not
substitute its current digest. The phase 2 pure model's receipt does not
include that digest yet: the future GAS adapter needs this explicit
projection response contract before production wiring. Backpressure stops
new unique writes when pending work reaches a finite limit; accepted
operations and tombstones are never discarded.

## Fencing and limitations

A trusted external high-water head anchor (generation, sequence, digest) is
required at every boot, and must match a checkpoint in the persisted chain.
The prototype cannot mint or update that external anchor or prove its
freshness. A modified or older-than-anchor manifest is rejected. A local lock
left by an unclean exit is intentionally not auto-cleared: an operator or a
future OS-backed ownership service must first prove the old writer dead.
Never remove a lock merely because its timestamp is old. Tests exercise
graceful restart, ambiguous commit and actual child-process exit after fsync
(with unsafe lock takeover rejected and test-only lock removal after proven
child exit); real multi-process fencing,
power-loss behavior and externally durable anchor storage are not yet
certified. The model keeps full journal/receipts/tombstones; it must stop
before filesystem quotas or snapshot-size constraints and needs a proved
checkpoint/compaction design for scale.

Production remains on legacy authority. The prototype entry still accepts only
synthetic temporary storage. Use the separate staging daemon only under its
explicit fenced activation contract; never point it at production storage.
A later adapter must implement a server-only credential and owner-controlled
exclusive authority fence, complete shadow snapshot capture, real
staging commit and crash/replay tests, durable external high-water anchor and
compatibility reads before any cutover. Old legacy writers must reject while
unified authority is active. Rollback after unified writes freezes writes,
checks trusted anchor and verified journal/replay, and resumes only with an
explicit new fenced generation; never restore older files as a writable
state or re-enable legacy direct writes. No automatic tombstone recovery
or migration eviction is permitted. Normal publish eviction remains the
explicit oldest-ID operation under same snapshot CAS (future adapter also
protects pending work).

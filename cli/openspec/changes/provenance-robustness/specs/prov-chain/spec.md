# Spec Delta

## MODIFIED Requirements

### Requirement: Hash chain computation at flush time

The system SHALL compute a chain hash on each provenance flush as
`SHA-256(prev_chain_hash_bytes || chunk_json_bytes)` where `chunk_json_bytes`
is the merged PROV-JSON delta of ONLY the pending batch being sealed (`O(|batch|)`
per flush), and `prev_chain_hash_bytes` is the previous `provenance_chain` link's
`chain_hash` decoded from hex (or `SHA-256("")` for genesis `seq = 1`). The
result SHALL be hex-encoded and appended as a new immutable link row in
`provenance_chain` rather than overwriting previous links.

#### Scenario: Initial flush computes chain hash from the empty seed

- **WHEN** the recorder flushes provenance for a new analysis with no `provenance_chain` rows
- **THEN** the chain hash is `SHA-256(SHA-256("") || chunk_json_bytes)`
- **AND** link `seq = 1` is appended to `provenance_chain` with `payload_kind = 'delta'` and `prev_chain_hash = NULL`

#### Scenario: Subsequent flush chains from the previous hash

- **WHEN** the recorder flushes a second batch for an analysis whose head is `seq = 1` with `chain_hash = H_1`
- **THEN** the new chain hash is `SHA-256(bytes(H_1) || delta_chunk_2_bytes)` computed over only the new batch
- **AND** link `seq = 2` is appended with `prev_chain_hash = H_1` while link `seq = 1` remains untouched

#### Scenario: Chain hash cascades on modification

- **WHEN** the `payload_json` of any historical link `seq = k` is modified
- **THEN** full genesis-to-tip verification recomputes a mismatch at `seq = k` and returns `tampered`

### Requirement: Signature stored alongside chain hash

The system SHALL sign each link's `chain_hash` with the Ed25519 private key (per
`prov-signing`) before writing to SQLite, and SHALL atomically append the signed
`provenance_chain` row and delete the drained `provenance_pending_events` rows
(`id <= maxId`) in one `IMMEDIATE` SQLite transaction.

#### Scenario: Flush writes provenance, chain hash, and signature together

- **WHEN** the recorder flushes pending rows `id <= k` and a signing keypair is available
- **THEN** `provenance_chain` receives `(seq = headSeq + 1, payload_json, prev_chain_hash, chain_hash, signature)` and `provenance_pending_events` deletes only `id <= k` in one transaction
- **AND** any event `id = k + 1` spooled during async signing stays in `provenance_pending_events` for the next link

#### Scenario: Flush cannot obtain a signing key — nothing is persisted

- **WHEN** the recorder flushes but the signing key cannot be obtained
- **THEN** no `provenance_chain` link is inserted and the pending rows remain in `provenance_pending_events` for retry

#### Scenario: Concurrent cross-process flush conflict reloads state and retries without forking

- **WHEN** two processes concurrently compute and attempt to insert `seq = n + 1` for the same analysis
- **THEN** the loser's insert fails with `constraint_violation`, the loser invalidates its in-memory `ProvSeenState` for that analysis, reloads both the new head `(n + 1, H_{n+1})` and remaining `provenance_pending_events` rows, skips commit if none remain, or else re-signs the remaining batch and commits as `seq = n + 2`

### Requirement: Integrity columns are part of the baseline schema

The `analyses` table SHALL retain its four baseline provenance columns
(`provenance`, `provenance_chain_hash`, `provenance_signature`,
`provenance_prev_chain_hash`) in migration 1 without rebuilding `analyses`.
Migration 15 SHALL introduce `provenance_chain` as the single authoritative store
for signed provenance history, backfilling existing signed rows at `seq = 1` with
`payload_kind = 'legacy_snapshot'` and clearing those four columns on migrated rows.

#### Scenario: Baseline migration creates all four integrity columns

- **WHEN** the migration runner executes against a fresh database
- **THEN** migration 1 creates `analyses.provenance`, `provenance_chain_hash`, `provenance_signature`, and `provenance_prev_chain_hash` without rebuilding `analyses`
- **AND** migration 15 backfills signed rows into `provenance_chain(seq = 1, payload_kind = 'legacy_snapshot')` and clears those four columns to `NULL`

#### Scenario: prev_chain_hash rotates on each flush

- **WHEN** a new signed flush appends link `seq = n + 1` into `provenance_chain`
- **THEN** its `prev_chain_hash` equals link `seq = n`'s `chain_hash` (enforced by SQLite trigger `trg_prov_chain_insert_order`)

## ADDED Requirements

### Requirement: Append-only multi-link provenance chain

`provenance_chain` MUST be append-only at the SQLite layer: `BEFORE UPDATE`
triggers MUST abort all updates; `BEFORE DELETE` triggers MUST abort direct
deletes while the parent `analyses` row still exists (permitting `ON DELETE CASCADE`
when the analysis itself is deleted); and `BEFORE INSERT` triggers (created after
Migration 15 backfill) MUST reject runtime inserts with
`payload_kind = 'legacy_snapshot'` (while invalid enum strings fail the column
`CHECK` constraint) and enforce contiguous `seq` and `prev_chain_hash` equality
with `seq - 1`.

#### Scenario: Direct update, direct delete, gap, fork, or runtime legacy_snapshot insert is rejected

- **WHEN** SQL attempts to update a `provenance_chain` row, delete a link while its parent analysis exists, insert `seq = 3` after `seq = 1`, insert a wrong `prev_chain_hash`, or insert `payload_kind = 'legacy_snapshot'` at runtime
- **THEN** SQLite rejects the statement with a constraint or trigger error
- **AND** deleting the parent `analyses` row cascades cleanly removing all its `provenance_chain` rows

### Requirement: External monotonic chain-head rollback anchor

Before sealing a new link and before advancing `<configDir>/inflexa/prov_chain_heads.json`
(mode `0600`, serialized under an advisory lock file), the recorder SHALL verify
that SQLite's current chain still extends any existing anchor for `analysisId`
(`headSeq >= anchor.seq && linkAt(anchor.seq).chainHash === anchor.chainHash`).
If the DB was rolled back or forked relative to the anchor, the recorder MUST
fail closed (quarantine `analysisId`) and MUST NEVER overwrite the anchor.
`verifyAnalysisIntegrity` SHALL pass the stored anchor for `analysisId` to
`verifyProvenanceChain`, reporting `tampered` on rollback or fork. When an analysis is deleted at the server/module layer, its anchor entry SHALL
be pruned from `prov_chain_heads.json` before evicting in-memory provenance
state (never from `cli/src/db/`), and `recordChainHeadAnchor` SHALL read
`{ analysisExists, hashAtNext, hashAtExisting }` in one SQLite snapshot inside
the lock so concurrent deletion returns `ok(undefined)` without false rollback.
Startup recovery (`recoverPendingProvenance`) and `flushProvenanceAsync` SHALL
reconcile committed SQLite chain heads against `prov_chain_heads.json` so a
crash between SQLite commit and anchor write catches up durably on restart. A
test-override hook (`resetChainHeadsForTests(overridePath?)`) SHALL isolate
tests.

#### Scenario: Whole-database rollback to an older SQLite copy is detected

- **GIVEN** an analysis with 3 signed links anchored at `seq = 3` in `prov_chain_heads.json`
- **WHEN** the SQLite database file is replaced with an older backup containing only links `1..2`
- **THEN** `verifyAnalysisIntegrity` returns `{ status: "tampered", detail }` naming the rollback

#### Scenario: Crash between SQLite commit and anchor write produces no false positive

- **GIVEN** `prov_chain_heads.json` anchored at `{ seq: 2, chainHash: H_2 }` while SQLite already committed link `seq = 3` chained from `H_2`
- **WHEN** `verifyAnalysisIntegrity` runs
- **THEN** verification returns `{ status: "valid" }`

### Requirement: Fail-closed corrupt chain quarantine

Neither a corrupt stored PROV-JSON chunk (in `provenance_chain`,
`provenance_pending_events`, or an unsigned legacy `analyses.provenance`) nor a
SQLite read failure SHALL ever reset the chain, delete in-memory state to start
fresh, or overwrite existing provenance rows. Upon detecting stored corruption,
the recorder MUST latch the analysis as quarantined in memory, preserve all stored
rows untouched as tamper evidence, log subsequent incoming events to
`provenance_drops`, and fail `verify`, `export`, `lineage`, and `run` explicitly.
No automatic or CLI chain-reset command SHALL exist.

#### Scenario: Corrupt stored chunk is preserved and never overwritten by subsequent events

- **GIVEN** an analysis whose `provenance_chain` row contains corrupt JSON
- **WHEN** new provenance events arrive and flush runs
- **THEN** the corrupt row remains untouched, zero new chain links are appended, incoming events are logged to `provenance_drops`, and `verifyAnalysisIntegrity` returns `tampered`

#### Scenario: Transient DB read error does not reset an existing chain

- **WHEN** reading the existing chain fails due to a database error during event recording
- **THEN** the recorder fails closed without clearing or overwriting existing chain history

### Requirement: Unsigned legacy row upgrade on new event

When an analysis has an unsigned pre-migration document (`provenance_chain` is
empty and `analyses.provenance IS NOT NULL`), read-only verification SHALL
continue returning `{ status: "unsigned" }` without fabricating a signature.
When a new provenance event arrives for that analysis, `loadSeenState` SHALL seed
from `analyses.provenance` (failing closed if corrupt) and the flush sealing
`seq = 1` SHALL merge `[legacyProvJson, ...pendingDeltas]` via `mergeProvChunks`,
sign and insert `seq = 1` (`payload_kind = 'delta'`, `prev_chain_hash = NULL`),
delete the drained pending rows, and clear `analyses.provenance*` to `NULL` in
the same `IMMEDIATE` transaction so earlier unsigned records are preserved
losslessly.

#### Scenario: New event on an unsigned legacy analysis preserves legacy records in seq = 1

- **GIVEN** a pre-migration analysis with valid unsigned PROV-JSON in `analyses.provenance` and no `provenance_chain` rows
- **WHEN** a new provenance event is emitted and flushed
- **THEN** `provenance_chain` contains `seq = 1` (`payload_kind = 'delta'`, `prev_chain_hash = NULL`) holding both the legacy records and the new event, `analyses.provenance` is `NULL`, and `verifyAnalysisIntegrity` returns `valid`

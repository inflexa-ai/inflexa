# Spec Delta

## MODIFIED Requirements

### Requirement: Lookup indexes

The migrations MUST leave exactly these explicitly-declared indexes:

- the FK lookup indexes `idx_analyses_anchor` on `analyses(anchor_id)` and `idx_run_seen_marks_analysis` on `run_seen_marks(analysis_id)`
- `uq_sources_project_kind` on `sources(project_id, kind)`, which keeps one source of each kind for each project and serves the FK lookup of `sources.project_id`
- `idx_source_items_walk` on `source_items(source_id, iif(is_dir, entry || '/', entry))` where `removed_at IS NULL`, which gives the live items of a source in the order of the walk of a pass
- the unique index `uq_source_items_entry` on `source_items(source_id, entry_key)`, which serves the FK lookup of `source_items.source_id`, and the unique partial index `uq_source_items_path` on `source_items(source_id, path)` where `removed_at IS NULL`
- `idx_source_items_live` on `source_items(source_id, entry_key)` where `removed_at IS NULL`, which serves the item list and its count with no read of a tombstone
- `idx_source_items_tombstones` on `source_items(source_id, removed_at, id)` where `removed_at IS NOT NULL`, which serves the keyset read of the tombstones of a source
- `idx_source_items_removed_path` on `source_items(source_id, path)` where `removed_at IS NOT NULL`, which serves the tombstone path probe during C40 folder allocation
- `idx_analyses_project_activity` on `analyses(project_id, last_activity_at, id)`, which serves the FK lookup of `analyses.project_id` and the sibling read of the view of a project
- `idx_source_states_pending` on `source_states(source_id)` where `profile_pending = 1`, which serves the read of the pending profiles at the start sweep
- `idx_analyses_activity` on `analyses(last_activity_at, id)`, which serves the activity order of the analysis list
- `uq_projects_anchor` on `projects(anchor_id)` where `anchor_id IS NOT NULL`, which keeps one project for each folder
- `idx_llm_usage_scope` on `llm_usage(scope_kind, scope_id)`
- `idx_ps_flight_subs_flight` on `package_store_flight_subscriptions(flight_id)`, and the two unique partial indexes `uq_ps_flight_subs_analysis` on `(flight_id, analysis_id)` where `analysis_id IS NOT NULL` and `uq_ps_flight_subs_host` on `(flight_id)` where `analysis_id IS NULL`
- `uq_picker_pins_path`, the unique index on `picker_pins(path)`
- `idx_recent_files_scope` on `recent_files(analysis_id, updated_at)`, which serves the newest-first read of one scope and the FK lookup
- the two unique partial indexes that keep one row for each path of a scope: `uq_recent_files_analysis` on `recent_files(path, analysis_id)` where `analysis_id IS NOT NULL`, and `uq_recent_files_machine` on `recent_files(path)` where `analysis_id IS NULL`
- `idx_prov_pending_analysis` on `provenance_pending_events(analysis_id, id)` and `idx_prov_drops_analysis` on `provenance_drops(analysis_id, created_at, id)`, added by migration 15

The chat-table indexes are dropped with their tables by migration 2. Migration 14 drops `idx_analyses_project` and the indexes of `analysis_inputs` with that table. `provenance_chain` has no extra declared index because its composite `PRIMARY KEY (analysis_id, seq)` leads with `analysis_id` and serves both FK cascade lookup and ordered chain reads. `legacy_input_moves`, `source_item_states`, and `source_reports` have no declared index, and `source_states` has only the partial index above. SQLite's own `sqlite_autoindex_*` entries are outside this set — they are implicit, not declared.

#### Scenario: FK lookup indexes exist

- **WHEN** all migrations have been applied
- **THEN** exactly those named indexes exist over their stated columns, and no other explicitly-declared index does
- **AND** `idx_sessions_analysis`, `idx_messages_session`, `idx_parts_message`, and `idx_parts_session` do not exist

### Requirement: DB accessors for integrity columns

The system SHALL provide DB accessors in `src/db/primary_query.ts` and
`src/db/primary_mutation.ts` over `provenance_chain`, `provenance_pending_events`,
and `provenance_drops`:

- `countPendingProvenanceEvents(analysisId)`,
  `listAnalysesWithPendingProvenance()`,
  `listProvenanceChainHeads()` (lightweight `(analysisId, seq, chainHash)` scan for crash-durable external anchor reconciliation),
  `getProvenanceAnchorCheckSnapshot(analysisId, nextSeq, existingSeq)` (single SQLite read transaction distinguishing concurrent deletion from rollback/fork inside the anchor lock),
  `withAnalysisProvenanceReadSnapshot(analysisId, anchorSeq, resolve)` (metadata-first single SQLite read transaction so read-cache hits skip scanning `payload_json`),
  `getAnalysisVerificationSnapshot(analysisId)` (single SQLite read transaction),
  `getAnalysisRecorderSnapshot(analysisId)` (single SQLite read transaction),
  and `getProvenanceFlushSnapshot(analysisId, anchorSeq)` (single `O(|batch|)` SQLite read transaction)
  in `src/db/primary_query.ts` (keeping `src/db/` free of `@inflexa-ai/prov-kernel` runtime imports).
- `appendPendingProvenanceEvent(analysisId, deltaJson, createdAt)`,
  `commitProvenanceChainLink(params)` (atomically inserting `provenance_chain`,
  deleting drained `provenance_pending_events` where `id <= maxPendingId`, and
  optionally clearing legacy `analyses.provenance*` columns when sealing `seq = 1`
  from an unsigned legacy row, all inside one `IMMEDIATE` transaction), and
  `insertProvenanceDrop(params)` in `src/db/primary_mutation.ts`.
- `getAnalysisProvenance(id)`, `getAnalysisIntegrity(id)`, and
  `getVerifiedAnalysisProvenance(id)` in `src/modules/prov/document.ts` SHALL
  materialize PROV-JSON over the single-transaction SQLite snapshots (failing
  closed on quarantine, external head-anchor rollback/fork, inconsistent legacy
  columns, corrupt chunks, and unsealed pending rows; `getVerifiedAnalysisProvenance`
  additionally runs full cryptographic `verifyProvenanceChain` before any export
  or attestation signing) and preserve compatibility for callers reading head
  metadata and materialized PROV-JSON (including
  `cli/scripts/crash_recovery/run_worker.ts`), returning `ok(null)` for an
  unknown analysis id.

#### Scenario: Read integrity columns

- **WHEN** `getAnalysisIntegrity(id)` is called for an analysis with signed links in `provenance_chain` (or an unsigned legacy row when `provenance_chain` is empty)
- **THEN** it returns the head `prevChainHash`, `chainHash`, `signature`, and materialized `provenance`
- **AND** an unknown id yields `ok(null)`, not an error

#### Scenario: Write provenance with integrity

- **WHEN** `commitProvenanceChainLink` runs with `seq = 1` and `maxPendingId = 3`
- **THEN** `provenance_chain` holds link `seq = 1` and `provenance_pending_events` deletes only rows `id <= 3` in one `IMMEDIATE` transaction

## ADDED Requirements

### Requirement: Append-only provenance chain, pending spool, and drop ledger tables

Migration 15 MUST add three tables without rebuilding `analyses`:

- `provenance_chain` (rowid table): `seq INTEGER NOT NULL CHECK (typeof(seq) = 'integer' AND seq >= 1)`,
  `created_at INTEGER NOT NULL`, `payload_kind TEXT NOT NULL CHECK (payload_kind IN ('delta', 'legacy_snapshot'))`,
  `payload_json TEXT NOT NULL CHECK (length(payload_json) > 0)`,
  `prev_chain_hash TEXT CHECK (prev_chain_hash IS NULL OR length(prev_chain_hash) > 0)`,
  `chain_hash TEXT NOT NULL CHECK (length(chain_hash) > 0)`,
  `signature TEXT NOT NULL CHECK (length(signature) > 0)`, `analysis_id TEXT NOT NULL REFERENCES analyses(id) ON DELETE CASCADE`,
  `PRIMARY KEY (analysis_id, seq)`, plus table `CHECK ((seq = 1 AND payload_kind = 'delta' AND prev_chain_hash IS NULL) OR (seq = 1 AND payload_kind = 'legacy_snapshot') OR (seq > 1 AND payload_kind = 'delta' AND prev_chain_hash IS NOT NULL))`.
- `provenance_pending_events`: `id INTEGER PRIMARY KEY AUTOINCREMENT`,
  `created_at INTEGER NOT NULL`, `delta_json TEXT NOT NULL CHECK (length(delta_json) > 0)`,
  `analysis_id TEXT NOT NULL REFERENCES analyses(id) ON DELETE CASCADE`,
  indexed by `idx_prov_pending_analysis ON provenance_pending_events(analysis_id, id)`.
- `provenance_drops`: `id TEXT PRIMARY KEY CHECK (length(id) > 0)`, `created_at INTEGER NOT NULL`,
  `event_type TEXT NOT NULL CHECK (length(event_type) > 0)`,
  `error_message TEXT NOT NULL CHECK (length(error_message) > 0)`,
  `event_json TEXT NOT NULL CHECK (length(event_json) > 0)`,
  `analysis_id TEXT NOT NULL REFERENCES analyses(id) ON DELETE CASCADE`,
  indexed by `idx_prov_drops_analysis ON provenance_drops(analysis_id, created_at, id)`.

In the same atomic migration transaction, Migration 15 MUST backfill every signed
`analyses` row (`provenance IS NOT NULL AND provenance_chain_hash IS NOT NULL AND provenance_signature IS NOT NULL`)
into `provenance_chain` at `seq = 1` with `payload_kind = 'legacy_snapshot'` and
clear the four `analyses.provenance*` columns on migrated rows (leaving unsigned
legacy rows untouched), and THEN create triggers `trg_prov_chain_no_update`,
`trg_prov_chain_no_delete` (forbidding direct deletes while parent `analyses` row
exists, allowing cascade), and `trg_prov_chain_insert_order` (forbidding runtime
`legacy_snapshot` inserts and enforcing contiguous `seq` and `prev_chain_hash`).

#### Scenario: Migration 15 backfills signed rows and enforces append-only triggers after backfill

- **GIVEN** a v14 database with one signed analysis and one unsigned legacy analysis
- **WHEN** migration 15 runs
- **THEN** the signed analysis is copied to `provenance_chain(seq = 1, payload_kind = 'legacy_snapshot')` with its `analyses.provenance*` columns cleared
- **AND** the unsigned legacy analysis keeps its `analyses.provenance` column and has no `provenance_chain` row
- **AND** subsequent runtime inserts with `payload_kind = 'legacy_snapshot'`, updates, direct deletes, gaps, or mismatched `prev_chain_hash` all fail with SQLite constraint/trigger errors
- **AND** deleting the parent analysis cascades cleanly across `provenance_chain`, `provenance_pending_events`, and `provenance_drops`

# cortex-state-layer Specification

## Purpose

Define the harness execution-state layer — the `cortex_*` application tables that
act as thin ledgers alongside the DBOS system database. The store runs on
Postgres (the `pg` driver directly) with the pgvector extension for the embeddings
of the notes; there is no SQLite path. App tables hold identity, status, and
reconciliation keys only — rich data (summaries, findings) lives in workspace
files, and the words of an agent about a file live in its note. Schema is
created and evolved on startup via idempotent `CREATE TABLE IF NOT EXISTS` plus
additive `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` / `DROP COLUMN IF EXISTS`
migrations, serialized across replicas by a Postgres advisory lock so concurrent
startups never race on DDL.

This spec covers `cortex_analysis_state` (per-analysis singleton: status and the
data-profile lifecycle) and the outputs of an analysis in `cortex_outputs`, which
carry the two reconciliation keys — `artifact_id` from provenance registration
and `file_key`, the key of the file.

## Requirements

### Requirement: cortex_analysis_state holds the status of an analysis

The `cortex_analysis_state` table SHALL store per-analysis singleton state with
the columns: `analysis_id` (TEXT, PRIMARY KEY), `status` (TEXT, NOT NULL),
`context` (TEXT, nullable), `created_at` (TEXT, NOT NULL), `updated_at` (TEXT,
NOT NULL).

The `context` column holds the texts that earlier releases stored. The harness
SHALL NOT read it and SHALL NOT write it, thus each stored text stays.

The `status` column SHALL NOT take the value `'suspended_insufficient_funds'`. A
versioned migration SHALL change each such row to `'active'`. The paused work of
an analysis is in `cortex_paused_work` (see the work-pause spec).

The table SHALL hold no state of a data profile, and no count of input files. A
versioned migration SHALL drop those columns. The profile of the files is in
`cortex_index_root_profiles` (see the index-root-data-profile spec).

The table SHALL NOT have a `user_id` column — user identity is derived from the
ambient credential's JWT `sub` claim at request time (the legacy `user_id` column
is dropped on startup).

The table SHALL NOT have a `billing_context` column — billing attribution is
resolved by the embedder at charge time, never persisted in the state layer
(the legacy `billing_context` column is dropped on startup).

#### Scenario: Analysis upserted without user_id column

- **WHEN** an analysis is created via `upsertAnalysis(pool, resourceId)`
- **THEN** a row is inserted with `status` `'active'` and no `context`
- **AND** no `user_id` column exists on the table

#### Scenario: Re-upsert replaces mutable fields

- **GIVEN** an analysis row with a text in `context`
- **WHEN** `upsertAnalysis` is called for that analysis
- **THEN** `updated_at` SHALL be replaced, and `context` SHALL keep its text
- **AND** `loadAnalysisStatus` SHALL give the status and no `context`

#### Scenario: Legacy billing_context column is dropped on startup

- **WHEN** startup runs against a database whose `cortex_analysis_state` still
  carries the legacy `billing_context` column
- **THEN** the column SHALL be dropped idempotently (`DROP COLUMN IF EXISTS`),
  and a database without it SHALL be unaffected

#### Scenario: The migration drops the profile of an analysis

- **GIVEN** a database of the earlier release with a stored profile of an analysis
- **WHEN** the migrations run
- **THEN** `cortex_analysis_state` holds no `data_profile_*` column and no `seed_input_count`, and the row keeps its status and its context

#### Scenario: Suspend and resume for each reason of the host

- **GIVEN** an analysis whose run pauses for a `suspend` error, with any reason of the host
- **WHEN** the user resumes the run
- **THEN** `status` stays `'active'` during the pause and after the resume
- **AND** the row does not store the reason

#### Scenario: An old suspended analysis reads as active

- **GIVEN** an analysis row with the status `'suspended_insufficient_funds'`
- **WHEN** the pending migrations run
- **THEN** the row has the status `'active'`

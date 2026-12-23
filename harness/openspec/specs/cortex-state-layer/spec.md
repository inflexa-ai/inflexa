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
data-profile lifecycle) and the items of an analysis in `cortex_items`, which
carry the two reconciliation keys — `artifact_id` from provenance registration
and `file_id` from upload sync.

## Requirements

### Requirement: cortex_analysis_state table schema

The `cortex_analysis_state` table SHALL store per-analysis singleton state with
the columns: `analysis_id` (TEXT, PRIMARY KEY), `status` (TEXT, NOT NULL),
`context` (TEXT, nullable),
`data_profile_status` (TEXT, **nullable**, default `'pending'`),
`data_profile_error` (TEXT, nullable), `data_profile_started_at` (TEXT,
nullable), `data_profile_completed_at` (TEXT, nullable), `data_profile_result`
(JSONB, nullable), `data_profile_workflow_id` (TEXT, nullable),
`seed_input_count` (INTEGER, nullable), `created_at` (TEXT,
NOT NULL), `updated_at` (TEXT, NOT NULL).

The `status` column SHALL NOT take the value `'suspended_insufficient_funds'`. A
versioned migration SHALL change each such row to `'active'`. The paused work of
an analysis is in `cortex_paused_work` (see the work-pause spec).

The `data_profile_status` column SHALL accept `'pending'`, `'running'`,
`'completed'`, and `'failed'`; `'running'` covers both initial profiling and
re-profiling, the distinction being made at the API layer by the presence of
`data_profile_result`. It SHALL also accept NULL, which means "no profile" —
`clearDataProfile` writes it when an analysis's input set empties (see the
data-profile-rerun spec), and startup SHALL drop the legacy NOT NULL constraint
from databases created before the column became nullable.

`data_profile_workflow_id` SHALL hold the DBOS workflow id of the profile attempt
that owns the row, written by the workflow body rather than by the trigger — the
ledger claim happens before the workflow id is minted, so only the body can report
the id of the attempt that actually started. The write SHALL be conditional on the
row still being `running`, so a late write cannot stamp an id onto a settled row.

Every claim into `running` SHALL clear the column, and `clearDataProfile` SHALL clear
it too. The claim is the moment a new attempt takes the row, so any id already there
belongs to a finished attempt: left in place it would leave a `running` row naming a
stream that has already drained, and a consumer would subscribe and observe nothing
with no way to distinguish that from a profile yet to report. NULL says "not
addressable yet", which is exactly true until the new body records its own id. This
is deliberately asymmetric with `data_profile_result`, which a re-profile claim
preserves: the result is content that stays valid until replaced, while the id is a
pointer to a live stream.

The column is nullable, and absence is a
normal state with two ordinary causes: a row claimed whose body has not yet
recorded its id, and a row written before the column existed. Both read back as
"this profile's stream is not addressable", which is true in each case. A consumer
resolves which durable event stream carries an analysis's profile activity from
this column, and SHALL NOT reconstruct it by pattern-matching workflow ids in
durability-engine tables (see the data-profile-observation spec).

The `data_profile_result` JSONB SHALL hold the whole stored profile, not a summary
of it: the overview, the items with their facts and their notes, the partition,
the input signature, and `profiledAt`. The data-profile-init spec owns the shape.
This row is the profile's only durable home, and no profile file exists on disk.

The table SHALL NOT have a `user_id` column — user identity is derived from the
ambient credential's JWT `sub` claim at request time (the legacy `user_id` column
is dropped on startup).

The table SHALL NOT have a `billing_context` column — billing attribution is
resolved by the embedder at charge time, never persisted in the state layer
(the legacy `billing_context` column is dropped on startup).

#### Scenario: Analysis upserted without user_id column

- **WHEN** an analysis is created via `upsertAnalysis(pool, resourceId, context,
  seedInputCount?)`
- **THEN** a row is inserted with `status` `'active'`, `context` from the
  argument, `data_profile_status` `'pending'`, and `seed_input_count` set
  from `seedInputCount` when supplied
- **AND** no `user_id` column exists on the table

#### Scenario: Re-upsert replaces mutable fields

- **WHEN** `upsertAnalysis` is called again for an existing analysis
- **THEN** `context` and `updated_at` SHALL be replaced, and
  `seed_input_count` SHALL be coalesced (kept when the new value is null)

#### Scenario: Legacy billing_context column is dropped on startup

- **WHEN** startup runs against a database whose `cortex_analysis_state` still
  carries the legacy `billing_context` column
- **THEN** the column SHALL be dropped idempotently (`DROP COLUMN IF EXISTS`),
  and a database without it SHALL be unaffected

#### Scenario: Data profile completed with input snapshot

- **WHEN** `completeDataProfile` runs after the data-profile task succeeds
- **THEN** `data_profile_status` SHALL become `'completed'` and
  `data_profile_result` SHALL be set with the whole stored profile — the
  overview, the items, and the partition — alongside `inputFileIds`,
  `inputFiles`, and `profiledAt`

#### Scenario: Re-run preserves the prior profile result

- **WHEN** a re-profile is claimed for a completed analysis via
  `tryRerunDataProfile` (or a retry of a failed analysis via
  `tryRetryDataProfile`)
- **THEN** `data_profile_status` SHALL transition to `'running'`,
  `data_profile_started_at` SHALL be refreshed, `data_profile_error` and
  `data_profile_completed_at` SHALL be cleared, and `data_profile_result` SHALL
  retain its prior value (NOT cleared)

#### Scenario: The profile workflow id is recorded by the body and read back

- **WHEN** a data-profile workflow body runs its first durable step
- **THEN** `data_profile_workflow_id` SHALL hold that workflow's DBOS id
- **AND** the data-profile status read SHALL expose it as `workflowId`

#### Scenario: A re-profile replaces the recorded workflow id

- **WHEN** a new profile attempt claims a row that already recorded a prior
  attempt's workflow id
- **THEN** the claim SHALL clear `data_profile_workflow_id`, so the row never names a
  finished attempt while it is `running`
- **AND** `data_profile_workflow_id` SHALL become the new attempt's id once that
  attempt's body records it

#### Scenario: A settled row keeps its recorded id

- **WHEN** a profile reaches `completed` or `failed`
- **THEN** `data_profile_workflow_id` SHALL retain the id of the attempt that produced
  it, so a consumer can still address that profile's drained stream
- **AND** only a subsequent claim or clear SHALL remove it

#### Scenario: A settled row is not stamped by a late write

- **GIVEN** a profile row whose status is `completed` or `failed`
- **WHEN** a workflow-id write for that analysis is attempted
- **THEN** the row is unchanged, because the write requires a `running` status

#### Scenario: A row predating the column reads back without one

- **WHEN** the data-profile status is read for a row written before
  `data_profile_workflow_id` existed
- **THEN** `workflowId` SHALL be null and the read SHALL otherwise succeed
  unchanged

#### Scenario: Suspend and resume for each reason of the host

- **GIVEN** an analysis whose run pauses for a `suspend` error, with any reason of the host
- **WHEN** the user resumes the run
- **THEN** `status` stays `'active'` during the pause and after the resume
- **AND** the row does not store the reason

#### Scenario: An old suspended analysis reads as active

- **GIVEN** an analysis row with the status `'suspended_insufficient_funds'`
- **WHEN** the pending migrations run
- **THEN** the row has the status `'active'`

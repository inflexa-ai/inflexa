# cortex-state-layer Specification

## Purpose

Define the harness execution-state layer — the `cortex_*` application tables that
act as thin ledgers alongside the DBOS system database. The store runs on
Postgres (the `pg` driver directly) with the pgvector extension for the workspace
vector index; there is no SQLite path. App tables hold identity, status, and
reconciliation keys only — rich data (summaries, findings, file descriptions)
lives in workspace files and the vector index, not in DB columns. Schema is
created and evolved on startup via idempotent `CREATE TABLE IF NOT EXISTS` plus
additive `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` / `DROP COLUMN IF EXISTS`
migrations, serialized across replicas by a Postgres advisory lock so concurrent
startups never race on DDL.

This spec covers the two analysis-scoped tables the state layer owns:
`cortex_analysis_state` (per-analysis singleton: status and the data-profile
lifecycle) and `cortex_artifacts` (the cross-run file registry that
carries the two reconciliation keys — `artifact_id` from provenance registration
and `file_id` from upload sync).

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

The `data_profile_result` JSONB SHALL hold the profiler's full output, not a
summary of it: the dataset-level classification (`summary`, `domain`, `subtype`,
`organism` with its taxon id and confidence, `tissue`, `cellType`, `condition`,
`accessions`, `experimentalDesign`, `qualityAssessment`) and the per-file records
(`path`, `description`, `dataType`, `format`, `rows`, `cols`, `tags`, `warnings`,
`metrics`), alongside the input signature and `profiledAt`. This row is
the profile's only durable home — no profile file exists on disk — so the
projection into it is total (see the data-profile-init spec). Every field past
`summary`/`profiledAt` SHALL be optional on read, so a
snapshot written before the record was widened still renders.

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
  `data_profile_result` SHALL be set with the profiler's full output — the
  dataset classification and the per-file records — alongside `inputFileIds`,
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

### Requirement: cortex_artifacts table schema

The `cortex_artifacts` table SHALL store the cross-run file registry with the
columns: `analysis_id` (TEXT, NOT NULL), `path` (TEXT, NOT NULL —
analysis-relative canonical path), `hash` (TEXT, NOT NULL — SHA-256), `size`
(BIGINT, NOT NULL), `role` (TEXT, NOT NULL), `source_step` (TEXT, nullable —
null for inputs), `source_run` (TEXT, nullable — null for inputs), `artifact_id`
(TEXT, nullable — provenance entity id set after registration), `file_id` (TEXT,
nullable — object-store id set after upload sync), `created_at` (TEXT, NOT NULL),
`unrecoverable_at` (TEXT, nullable), `file_type` (TEXT, nullable), `template`
(JSONB, nullable — the template that rendered the file), `owner_kind` (TEXT, NOT NULL,
default `'run'` — the owner of the file: `'run'`, `'thread'`, or `'analysis'`, the owner kinds of Nexus), `owner_id`
(TEXT, nullable — the thread id of a thread owner, else `NULL`. The run of a run owner is
`source_run`, and the analysis is `analysis_id`). The primary
key SHALL be `(analysis_id, path)`. Indexes SHALL exist on `(analysis_id,
source_run)` and `(analysis_id, artifact_id)`.

The `role` column SHALL hold the kind of file only: `'input'`, `'step_output'`, or
`'step_summary'`. The owner columns tell a run file from a file that a session wrote
outside a run. A session file has the role `'step_output'`. A `step_summary` row is the summary that the host writes for a
step. A row that a step registers has the owner `'run'`. The `CHECK` constraints,
added `NOT VALID`, admit only the three owner kinds, an `owner_id` only for a thread owner, and an `'input'` row
only with no run and no step. A row with
the role `'input'` has the owner `'analysis'`. The `template` column of a script that `run_template` wrote SHALL hold
the template with its version, the label, the method, the snapshot digest, and
the environment match, from the provenance record of the write. Each other row
holds no template. `size` is
BIGINT so files larger than 2 GB do not overflow on INSERT. There SHALL be no
`legacy_artifact_id` column or `idx_cortex_artifacts_legacy` index — they do not
exist in the current schema.

#### Scenario: An input row of an old replica is admitted

- **WHEN** a replica of a release with no owner column inserts an `'input'` row with no run and no step
- **THEN** the row lands with the default owner `'run'`, the page reads it as a run row with no run, and the report pin keeps it

#### Scenario: A host registers an input file

- **WHEN** a host registers an input file (the harness registers none)
- **THEN** a row is inserted with `role='input'`, `source_step` and `source_run`
  NULL, `owner_kind='analysis'`, `file_id` set to the upstream file identity when known, and `artifact_id`
  NULL

#### Scenario: An input row with a run or a step is refused

- **WHEN** a writer inserts an `'input'` row with a run or a step
- **THEN** Postgres refuses the insert with `23514`, and the ledger does not change

#### Scenario: Step output registered after execution

- **WHEN** a sandbox step completes and produces output files
- **THEN** each output file is inserted with `role='step_output'`, `source_step`
  the step id, `source_run` the run id, `owner_kind='run'`, `owner_id` NULL,
  and `artifact_id`/`file_id` NULL

#### Scenario: Batched upsert is a single multi-row statement

- **WHEN** `upsertArtifacts(pool, entries)` registers a step's full manifest
- **THEN** it SHALL write every entry in one round-trip via a multi-row `INSERT
  ... VALUES (...), (...), ...` with `ON CONFLICT (analysis_id, path) DO UPDATE`
  (not a per-row loop and not a driver `batch()` call)

#### Scenario: Artifact id filled after provenance registration

- **WHEN** `registerStepArtifacts` registers artifacts and receives entity ids
- **THEN** `updateArtifactId(pool, resourceId, path, artifactId, fileType?)`
  SHALL set the `artifact_id` column (and coalesce `file_type`)

#### Scenario: File ids filled after upload sync

- **WHEN** the sync pass confirms uploads and receives `{ artifactId, fileId }`
  pairs
- **THEN** `updateFileIds(pool, pairs)` SHALL set each row's `file_id` in one
  `UPDATE ... FROM (VALUES ...)` statement keyed by `artifact_id`

#### Scenario: Querying a step's unsynced artifacts

- **WHEN** `queryUnsyncedStepArtifacts(pool, resourceId, runId, stepId)` is
  called
- **THEN** it SHALL return that step's rows where `artifact_id IS NOT NULL AND
  file_id IS NULL AND role IN ('step_output', 'step_summary')`, ordered by `created_at`

#### Scenario: A rendered script records its template

- **WHEN** a step registers a script that `run_template` wrote
- **THEN** the row of the script holds the template, the label, the method, the snapshot digest, and the environment match
- **AND** each other row of the step holds no template

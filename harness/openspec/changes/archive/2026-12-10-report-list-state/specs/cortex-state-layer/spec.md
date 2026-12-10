## MODIFIED Requirements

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

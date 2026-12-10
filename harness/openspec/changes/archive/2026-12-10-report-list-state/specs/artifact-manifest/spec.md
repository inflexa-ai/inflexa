## MODIFIED Requirements

### Requirement: cortex_artifacts is the local ledger

The `cortex_artifacts` table SHALL be the local ledger for file registration and
provenance tracking. Each row SHALL carry: `analysis_id` (TEXT, NOT NULL),
`path` (TEXT, NOT NULL — analysis-relative canonical path), `hash` (TEXT, NOT
NULL), `size` (BIGINT, NOT NULL), `role` (TEXT, NOT NULL — the kind of file, one of `'input'`,
`'step_output'`, or `'step_summary'`), `source_step` (TEXT, nullable), `source_run` (TEXT, nullable),
`owner_kind` (TEXT, NOT NULL — `'run'`, `'thread'`, or `'analysis'`, the owner kinds of Nexus), `owner_id` (TEXT,
nullable — the thread id of a thread owner, else `NULL`: the run of a run owner is `source_run`, as in Nexus),
`artifact_id` (TEXT, nullable — external artifact ID, set only when the registry
returns one), `file_id` (TEXT, nullable — external file ID, set only when an
adapter syncs bytes), `file_type` (TEXT, nullable), `unrecoverable_at` (TEXT,
nullable), `template` (JSONB, nullable — the template of a script that
`run_template` wrote), and `created_at` (TEXT, NOT NULL). The primary key is `(analysis_id,
path)`. The table SHALL NOT store file descriptions or metadata — the vector
index owns those.

#### Scenario: Artifact registered with canonical path

- **WHEN** a step produces `results.csv` in its work directory in the sandbox
- **THEN** the artifact is registered with `path = 'runs/{runId}/{stepId}/work/results.csv'`
- **AND** `hash` contains the SHA-256 content hash and `role = 'step_output'`

- **AND** the row has `owner_kind = 'run'`

#### Scenario: A session file is registered with its owner

- **WHEN** the session of the thread `t-1` writes `report-sessions/t-1/derived/by_group.csv` with the owner thread `t-1`
- **THEN** the row has `role = 'step_output'`, `source_run` and `source_step` NULL, `owner_kind = 'thread'`, and `owner_id = 't-1'`

#### Scenario: A file of write_file is owned by the analysis

- **WHEN** a session writes `notes/summary.md` with `write_file`
- **THEN** the row has `owner_kind = 'analysis'` and `owner_id` NULL

### Requirement: Artifact upsert semantics

`upsertArtifacts` SHALL use a Postgres `INSERT ... ON
CONFLICT (analysis_id, path) DO UPDATE` that updates `hash`, `size`, `role`,
`source_step`, `source_run`, `owner_kind`, `owner_id`, and `template`, and `COALESCE`s `file_type` and `file_id`.
An entry of the role `input` SHALL have no run and no step, and an entry of each other role SHALL name its run and its step. The type of the entry SHALL refuse a different shape at compile time.
Each row that it writes with a run SHALL have the owner `'run'`, and its run is `source_run`. An `input` row SHALL have the owner `'analysis'`.
`upsertArtifacts` SHALL write every entry in a single round-trip via a multi-row
`INSERT ... VALUES (...), (...), ...`. Re-execution of a step SHALL update the
existing row rather than fail on the duplicate key.

#### Scenario: Re-execution updates the existing row

- **WHEN** a step is re-executed and produces the same output path
- **THEN** the existing `cortex_artifacts` row is updated with the new `hash`, `size`, and `source_run`, and no duplicate row is created

The upsert of a session file SHALL update a conflicting row only when it is a session row: the owner is a thread or the analysis, it has no run, and its role is not `input`. Thus a session write never changes a run row, and a step registration of a path replaces a session row whole, with the owner `'run'`.

#### Scenario: An input registration is owned by the analysis

- **WHEN** the registration writes the `input` row `data/inputs/f1/counts.csv`
- **THEN** the row has no run, no step, `owner_kind = 'analysis'`, and `owner_id` NULL
- **AND** a later session write or session delete of that path does not change the row

#### Scenario: A step registration replaces a session row

- **GIVEN** a session row of `runs/r1/s1/output/a.csv` with the owner thread `t-1`
- **WHEN** step `s1` of run `r1` registers the same path
- **THEN** the row has the role `step_output`, the run `r1`, the step `s1`, and the owner `run` with no `owner_id`

### Requirement: The artifact ledger helpers give a Result

`src/state/artifacts.ts` MUST export these helpers. Each helper takes a `Querier` first and returns
`ResultAsync<…, DbError>`:

- `upsertArtifacts(pool, entries)`: the upsert of the artifact upsert semantics requirement.
- `upsertSessionArtifact(pool, input)`: the row of a file that a session wrote outside a run.
- `deleteSessionArtifacts(pool, analysisId, paths)` and `deleteSessionArtifactsUnder(pool, analysisId, dirs)`: the deletes of the session rows of a list of paths and of a list of session folders.
- `queryUnsyncedStepArtifacts(pool, resourceId, runId, stepId)`: the rows of the optional external sync tracking requirement.
- `queryStepArtifactPaths(pool, resourceId, runId, stepId, limit)`: the step outputs of a step, most consequential first.
- `queryAnalysisArtifacts(pool, analysisId)`: each artifact of an analysis that is not a session row, ordered by path.
- `queryArtifactPage(pool, analysisId, query)`: one page of the ledger of an analysis, and the count of the rows that its filters select.
- `queryArtifactOrigins(pool, analysisId, paths)`: the run and the step of each path of a list that has a row.
- `countArtifactsByRuns(pool, analysisId, runIds)`: the count of the step outputs of each run of a list.
- `updateArtifactId(pool, resourceId, path, artifactId, fileType?)` and `updateFileIds(pool, pairs)`: the sync writes.

A driver failure MUST be an `err`, never a throw. Absence rides the `ok` channel as `[]` or `0`. A workflow body or a
step body changes an `err` into a throw with `unwrapOrThrow`. Each other caller keeps the Result.

#### Scenario: A driver failure is an err

- **GIVEN** a `Querier` whose query rejects
- **WHEN** the harness calls `upsertArtifacts`
- **THEN** it gives an `err` with the `op` `artifacts.upsertArtifacts`, and it does not throw

#### Scenario: No matching row is an empty ok

- **WHEN** the harness calls `queryArtifactOrigins` with paths that no row holds
- **THEN** it gives `ok([])`

### Requirement: One read gives a page of the artifact ledger of an analysis

The state module MUST give a paged read of the artifact ledger. The read takes a `Querier`, an analysis id, the filters, a sort, a limit, and an offset. It MUST give the entries of one page, `total`, and `extensionCounts`. `total` is the exact count of the rows that the filters select.

The read MUST give each ledger row of the analysis that the filters select. This includes an `input` row, a `step_output` row of a run or of a session, and a row that carries `unrecoverable_at`. Each entry MUST carry these fields:

- `path`, the workspace-relative path of the row
- `size`, in bytes, as a number
- `fileType`, the `file_type` of the row, or `null`
- `role`, `input`, `step_output`, or `step_summary`
- `ownerKind`, `run`, `thread`, or `analysis`. A row with a run is `run`.
- `runId` and `stepId`, the `source_run` and the `source_step` of the row, or `null`
- `threadId`, the owner id of a thread owner, else `null`
- `createdAt`, as the ledger stores it

The extension of a path is the text after the last dot of the file name, in lower case. The file name is the part of the path after the last `/`. A file name has no extension in each of these cases:

- It has no dot.
- Its only dot is its first character.
- It ends with a dot.

Thus `runs/r1/s1/figures/Volcano.PNG` has the extension `png`, and `a.tar.gz` has `gz`. `.bashrc` and `notes.` have no extension.

The filters MUST combine with AND. A filter that is absent MUST select each row:

- `runId` selects the rows whose `source_run` is equal to the value.
- `stepId` selects the rows whose `source_step` is equal to the value.
- `fileType` selects the rows whose `file_type` is equal to the value.
- `q` selects the rows whose path holds the value, with no regard to case. Each character of `q` MUST match only itself, thus `%` and `_` are not wildcards.
- `path` selects the row whose path is equal to the value. Case is significant.
- `role` is `input`, `step_output`, or `step_summary`. It selects the rows whose `role` is equal to the value.
- `extensions` is a list of extensions in lower case. It selects the rows whose path has an extension that is in the list. A row with no extension never matches. An empty list MUST select each row.

`extensionCounts` MUST give one entry `{ extension, count }` for each extension that a selected row has. It MUST give one entry with `extension` `null` for the selected rows that have no extension. It MUST give no entry with a count of 0. The entries MUST be in the order of the extension, and the `null` entry MUST come last. The sum of the counts MUST be equal to `total`. The entries do not depend on the sort, the limit, or the offset.

The sort `path` MUST order the entries by path. The sort `recent` MUST order the entries by `created_at`, newest first, and the path MUST break a tie. The read MUST give at most `limit` entries, from the position `offset` of the sort.

The read MUST send at most two statements, whatever the filters, the limit, and the size of the ledger. Each statement MUST select the rows of the one analysis through the leading column of the primary key. Thus the read never visits a row of a different analysis. A failed query MUST ride the error channel as a `DbError`.

#### Scenario: The figures that match a text

- **GIVEN** analysis `a1` with `runs/r1/s1/figures/Volcano.png` and `runs/r2/s3/figures/volcano_up.png` of the type `figure`, and `runs/r1/s1/output/volcano.csv` of the type `output`
- **WHEN** the read runs for `a1` with `fileType` `figure` and `q` `VOLCANO`
- **THEN** it gives the two figures in path order, each with its run and its step, and `total` is 2

#### Scenario: A wildcard character matches only itself

- **GIVEN** analysis `a1` with `runs/r1/s1/output/a_b.csv` and `runs/r1/s1/output/axb.csv`
- **WHEN** the read runs with `q` `a_b`
- **THEN** it gives only `runs/r1/s1/output/a_b.csv`

#### Scenario: The newest artifacts come first

- **GIVEN** three rows of analysis `a1` that were registered at different times
- **WHEN** the read runs with the sort `recent`
- **THEN** the newest row comes first

#### Scenario: A page past the end

- **GIVEN** analysis `a1` with 3 ledger rows
- **WHEN** the read runs with a limit of 2 and an offset of 4
- **THEN** it gives no entry, `total` is 3, and the counts of `extensionCounts` sum to 3

#### Scenario: The rows of a different analysis stay out

- **GIVEN** analysis `a1` with `runs/r1/s1/output/x.csv` and analysis `a2` with `runs/r9/s1/output/x.csv`
- **WHEN** the read runs for `a1` with `q` `x.csv`
- **THEN** it gives only the row of `a1`

#### Scenario: An exact path selects one row

- **GIVEN** analysis `a1` with `runs/r1/s1/output/de.csv` and `runs/r2/s1/output/de.csv.bak`
- **WHEN** the read runs with `path` `runs/r1/s1/output/de.csv`
- **THEN** it gives only that row, with the run `r1` and the step `s1`, and `total` is 1

#### Scenario: An exact path is case-sensitive

- **GIVEN** analysis `a1` with `runs/r1/s1/output/de.csv`
- **WHEN** the read runs with `path` `runs/r1/s1/output/DE.csv`
- **THEN** it gives no entry, and `total` is 0

#### Scenario: The figures by their extensions

- **GIVEN** analysis `a1` with `runs/r1/s1/figures/a.PNG`, `runs/r1/s1/output/b.svg`, `runs/r1/s1/output/c.csv`, and `runs/r1/s1/output/README`
- **WHEN** the read runs with `extensions` `png` and `svg`
- **THEN** it gives the two images in path order, and `total` is 2

#### Scenario: The count of each extension of a run

- **GIVEN** run `r1` of analysis `a1` with `runs/r1/s1/figures/a.png`, `runs/r1/s1/figures/b.PNG`, `runs/r1/s1/output/c.csv`, and `runs/r1/s1/output/README`
- **AND** run `r2` with `runs/r2/s1/output/d.csv`
- **WHEN** the read runs with `runId` `r1` and a limit of 1
- **THEN** it gives one entry, and `total` is 4
- **AND** `extensionCounts` is `csv` with 1, `png` with 2, and `null` with 1, in this order

#### Scenario: The counts follow the filters

- **GIVEN** analysis `a1` with `runs/r1/s1/figures/a.png` and `runs/r1/s1/output/c.csv`
- **WHEN** the read runs with `extensions` `png`
- **THEN** `extensionCounts` is `png` with 1 only

#### Scenario: The run outputs of an analysis

- **GIVEN** analysis `a1` with the `input` row `data/inputs/f1/counts.csv`, two `step_output` rows of run `r1`, and one `step_output` row of run `r2`
- **WHEN** the read runs for `a1` with `role` `step_output` and no `runId`
- **THEN** it gives the three run outputs, and `total` is 3
- **AND** `extensionCounts` counts only the three run outputs
- **AND** `total` is equal to the sum of the counts that the grouped run count gives for `r1` and `r2`

#### Scenario: The input rows of an analysis

- **GIVEN** the rows of the scenario above
- **WHEN** the read runs for `a1` with `role` `input`
- **THEN** it gives only `data/inputs/f1/counts.csv`, and `total` is 1

#### Scenario: The statement count does not grow with the page

- **WHEN** the read runs with a limit of 1, and again with a limit of 200 and each filter
- **THEN** each read sends the same count of statements, and the count is at most 2

#### Scenario: A session file gives its owner

- **GIVEN** analysis `a1` with the session row `report-sessions/t-1/derived/by_group.csv` of the owner thread `t-1`, the session row `notes/summary.md` of the owner analysis, and a `step_output` row of run `r1`
- **WHEN** the read runs for `a1` with `role` `step_output`
- **THEN** it gives the three rows, and `total` is 3
- **AND** the row of `by_group.csv` has `ownerKind` `thread`, `threadId` `t-1`, and `runId` and `stepId` `null`
- **AND** the row of `notes/summary.md` has `ownerKind` `analysis` and `threadId` `null`
- **AND** the row of run `r1` has `ownerKind` `run` and `threadId` `null`

#### Scenario: A row with a run reads as a run row

- **GIVEN** a session row of `runs/r1/s1/output/a.csv` with the owner thread `t-1`
- **WHEN** a replica of a release with no owner column registers the same path for run `r1`, and it keeps the owner thread `t-1`
- **THEN** the read gives the row with `ownerKind` `run`, the run `r1`, and `threadId` `null`
- **AND** the report pin holds the row as a member

## ADDED Requirements

### Requirement: A host deletes the session rows under a folder that it removed

The state module MUST give a delete of the session rows (the owner is a thread or the analysis, with no run, and not an `input` row) of one analysis whose path is under one of a list of analysis-relative folders. A folder MUST be two non-empty segments with no trailing `/`, for example `report-sessions/t-1`, and the delete MUST refuse a different folder before it sends a statement. A path is under a folder when its first two segments are the folder and it has a third segment. The delete MUST NOT change a run row, a row of a different analysis, or a row of a folder that is not in the list. It MUST send one statement with no name. Thus Postgres plans it for the list that it gets and hashes the list, and its cost MUST NOT grow with the product of the folders and the rows. A generic plan (a named statement, or `plan_cache_mode = force_generic_plan`) does not hash the list. An empty list MUST send no statement. A host that removes the folder of a session calls it with the folders that it removed.

#### Scenario: The rows of a removed report folder

- **GIVEN** analysis `a1` with the session rows `report-sessions/t-1/derived/a.csv` and `report-sessions/t-10/derived/b.csv`, and a step row
- **WHEN** the delete runs for `a1` with the folder `report-sessions/t-1`
- **THEN** only the row of `report-sessions/t-1/derived/a.csv` is gone

#### Scenario: A malformed folder is refused before the statement

- **GIVEN** analysis `a1` with the session row `report-sessions/t-1/derived/a.csv`
- **WHEN** the delete runs for `a1` with the folders `report-sessions/t-1` and `report-sessions/`
- **THEN** the delete fails, and the row of `report-sessions/t-1/derived/a.csv` stays

#### Scenario: The cost does not grow with the list

- **GIVEN** analysis `a1` with many session rows under many report folders
- **WHEN** the delete runs with one folder, and again with 1,000 folders
- **THEN** each delete sends one statement, and the planned cost of the second is less than two times the cost of the first

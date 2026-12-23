## MODIFIED Requirements

### Requirement: Registration through the ArtifactRegistry seam

`registerStepArtifacts(db, registry, input, step, session)` SHALL: (1) build the
items of the files from the reconciled manifest — the role `output`, or
`summary` for the `summary.md` of the host, `path` prefixed
`runs/{runId}/{stepId}/`, the artifact type from the entry's inferred type, the
columns of the header of a table, and `template` from the provenance record of a script that `run_template` wrote —
with one item for each dataset and none for its members, and upsert them; (2) call the injected `ArtifactRegistry.register(input,
session)`; (3) write the returned external ids back via `setArtifactIds` for
paths the local upsert owns, in one statement for each page of files. If `register` gives `ok`, `registerStepArtifacts` MUST return
`{ localCount, externalRegistered, externalFailed, failureDetails }` as an `ok` value, where `localCount` counts the files of the step, also the members of a dataset, and `externalRegistered` counts each path of the step one time. When the artifacts array is
empty it SHALL return all-zero counts immediately and SHALL NOT call the registry.

`ArtifactRegistry.register` MUST be a gate, as the host-hooks capability describes. It MUST return
`ResultAsync<ExternalRegistrationResult, GateFailure>`, and it MUST give a failure as an `err`, never as a throw. A
partial outcome MUST be an `ok` value, not an `err`. If `register` gives an `err`, `registerStepArtifacts` MUST write
no new external id, and it MUST return that refusal as an `err` of the variant `refused`. A new item then has `artifact_id = NULL`, and an item of a step that runs again keeps the id that it has. The step then records the failure with the reason of the host.

If a write of the local ledger fails, `registerStepArtifacts` MUST stop at that write. It MUST return the `DbError` as
an `err` of the variant `ledger_failed`, and it MUST NOT throw. The step then fails the same as for a refusal with
`suspend: false`.

The registry's outcome is partial by contract — it commits per leaf and per
activity, with no batch-wide rollback — so `registered` and `failed` arriving
together describes a normal registration. `failed`, surfaced as
`failureDetails`, and `failedCount`, surfaced as `externalFailed`, SHALL both
describe only the **terminal** rejections: a rejected artifact whose bytes exist
nowhere but the step tree, and any rejection cascaded from one — a row the
registry rejected as a consequence of a genuine failure. A rejection of a file
that no activity in the payload references SHALL NOT appear in either, because
it registers nothing and so puts no bytes at risk. The two move together so that
the fail-fast message lists exactly the paths that cost the step something: a
`failed` array padded with harmless rejections would name them, during an
incident, in the same breath and the same format as the real ones.

A rejection the registry excludes SHALL still be reported, in `notCounted`, and
`registerStepArtifacts` SHALL log a warn record naming each such path and the
registry's reason for it. Excluding a rejection decides only that it is not
worth failing a step over; it is never licence to drop it silently, because that
record is the only place a reader can check the verdict against what the
external system actually said. The log SHALL be emitted by
`registerStepArtifacts` rather than left to the registry: the seam is
implementable by an embedder, and a rejection does not get to go unrecorded
because one implementation chose not to log it.

#### Scenario: Successful registration

- **WHEN** `registerStepArtifacts` is called with 3 reconciled artifacts
- **THEN** 3 items are upserted, the registry's `register` is called, returned external ids are stored via `setArtifactIds`, and the result is `{ localCount: 3, externalRegistered: 3, externalFailed: 0, failureDetails: [] }`

#### Scenario: External registration partially fails

- **WHEN** the registry returns some of the step's outputs in `failed`
- **THEN** accepted artifacts get their `artifact_id` stored, rejected ones retain `artifact_id = NULL`, and `externalFailed` reflects the count of terminal rejections

#### Scenario: A rejection that nothing references is surfaced, not counted

- **WHEN** the registry accepts every row except a file that no activity in the payload references
- **THEN** `notCounted` carries that path with the registry's reason, a warn record names the path and that reason, and both `externalFailed` and `failureDetails` are empty

#### Scenario: Empty artifact list short-circuits

- **WHEN** `registerStepArtifacts` is called with an empty artifacts array
- **THEN** it returns `{ localCount: 0, externalRegistered: 0, externalFailed: 0, failureDetails: [] }` and the registry is NOT called

#### Scenario: A register err fails the registration

- **GIVEN** a registry whose `register` gives `errAsync({ reason: "r", suspend: false })`
- **WHEN** the harness calls `registerStepArtifacts` with 3 reconciled artifacts
- **THEN** `cortex_items` holds 3 items with `artifact_id = NULL`
- **AND** `registerStepArtifacts` returns an `err` of the variant `refused` that carries the reason `r`, and it does not throw

#### Scenario: A failed ledger write fails the registration

- **GIVEN** a ledger connection whose write fails
- **WHEN** the harness calls `registerStepArtifacts` with 3 reconciled artifacts
- **THEN** `registerStepArtifacts` returns an `err` of the variant `ledger_failed` that carries the `DbError` of the upsert, and it does not throw

#### Scenario: A step with a dataset

- **WHEN** `registerStepArtifacts` is called with `output/de.csv` and the 21 files of the store `output/cells.zarr`, and the registry accepts each file
- **THEN** 2 items are upserted, the registry got 22 files, and the result has `localCount` 22 and `externalRegistered` 22

### Requirement: One read gives the origin of each path of a list

The state module MUST give a read that takes a `Querier`, an analysis id, and a list of workspace-relative paths. It MUST give one entry `{path, runId, stepId}` for each path of the list that has a ledger row of the analysis. `runId` and `stepId` are the `source_run` and the `source_step` of the row, or `null`. A path with no row MUST have no entry, with one exception: a member of a dataset of a step MUST give the run and the step of the dataset, because a member has no row. In a 10x folder and in a DICOM folder, only a file with the name of a member is one.

The read MUST run as one SQL statement for the whole list, through the key `(analysis_id, path)`. An empty list MUST give an empty result and send no query. A failed query MUST ride the error channel as a `DbError`. The caller bounds the length of the list.

#### Scenario: The origins of a page of paths

- **GIVEN** analysis `a1` with the step output `runs/r1/s1/output/de.csv` of run `r1` and step `s1`
- **AND** the input row `data/inputs/f1/counts.csv` of `a1`, and a row of analysis `a2` at `runs/r1/s1/output/de.csv`
- **WHEN** the read runs for `a1` with `runs/r1/s1/output/de.csv`, `data/inputs/f1/counts.csv`, and `runs/r1/s1/output/none.csv`
- **THEN** it gives two entries: `de.csv` with `r1` and `s1`, and `counts.csv` with `null` for each
- **AND** the path `none.csv` has no entry

#### Scenario: One statement serves the list

- **WHEN** the read runs for a list of 200 paths
- **THEN** it sends one query

#### Scenario: An empty list

- **WHEN** the read runs for an empty list
- **THEN** it gives `ok([])` and sends no query

#### Scenario: A chunk of a store of a step

- **GIVEN** the dataset `runs/r1/s1/output/cells.zarr` of step `s1`
- **WHEN** the read runs with `runs/r1/s1/output/cells.zarr/c/0/0`
- **THEN** it gives that path with `r1` and `s1`

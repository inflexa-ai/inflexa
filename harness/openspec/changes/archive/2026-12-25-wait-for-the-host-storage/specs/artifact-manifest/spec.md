## MODIFIED Requirements

### Requirement: Registration through the ArtifactRegistry seam

`registerStepArtifacts(db, registry, input, step, session)` SHALL: (1) build the
items of the files from the reconciled manifest — the role `output`, or
`summary` for the `summary.md` of the host, `path` prefixed
`runs/{runId}/{stepId}/`, the artifact type from the entry's inferred type, or `output` for a dataset, the
columns of the header of a table, and `template` from the provenance record of a script that `run_template` wrote —
with one item for each dataset and none for its members, upsert them, and delete each other item of the step, in one transaction; (2) call the injected `ArtifactRegistry.register(input,
session)`; (3) write the returned external ids back via `setArtifactIds` for
paths that have an item, in one statement for each page of files. If `register` gives `ok`, `registerStepArtifacts` MUST return
`{ entries, localCount, externalRegistered, externalFailed, failureDetails, notStored }` as an `ok` value, where `entries` holds the files and the datasets that the items stand for, `localCount` counts the files of the step, also the members of a dataset, and `externalRegistered` counts each path of the step one time. When the artifacts array is
empty it SHALL return no entries and all-zero counts immediately and SHALL NOT call the registry.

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

`notStored` holds the first 100 entries of `notCounted`, in the order of the registry. `registerStepArtifacts` MUST keep each path and each sentence as one line with no hidden character, a path with at most 500 characters and a sentence with at most 300. No later reader cleans them again. The registry gives there only a file whose content or record it does not hold, with a short sentence for an agent.

A rejection the registry excludes SHALL still be reported, in `notCounted`, and
`registerStepArtifacts` SHALL log each such path and the registry's reason for
it in warn records of at most 100 paths, each with the count of all of them. Excluding a rejection decides only that it is not
worth failing a step over; it is never licence to drop it silently, because that
record is the only place a reader can check the verdict against what the
external system actually said. The log SHALL be emitted by
`registerStepArtifacts` rather than left to the registry: the seam is
implementable by an embedder, and a rejection does not get to go unrecorded
because one implementation chose not to log it.

#### Scenario: Successful registration

- **WHEN** `registerStepArtifacts` is called with 3 reconciled artifacts
- **THEN** 3 items are upserted, the registry's `register` is called, returned external ids are stored via `setArtifactIds`, and the result has the 3 entries and `{ localCount: 3, externalRegistered: 3, externalFailed: 0, failureDetails: [] }`

#### Scenario: External registration partially fails

- **WHEN** the registry returns some of the step's outputs in `failed`
- **THEN** accepted artifacts get their `artifact_id` stored, rejected ones retain `artifact_id = NULL`, and `externalFailed` reflects the count of terminal rejections

#### Scenario: A rejection that nothing references is surfaced, not counted

- **WHEN** the registry accepts every row except a file that no activity in the payload references
- **THEN** `notCounted` carries that path with the registry's reason, a warn record names the path and that reason, and both `externalFailed` and `failureDetails` are empty

#### Scenario: Empty artifact list short-circuits

- **WHEN** `registerStepArtifacts` is called with an empty artifacts array
- **THEN** it returns `{ entries: [], localCount: 0, externalRegistered: 0, externalFailed: 0, failureDetails: [], notStored: [] }` and the registry is NOT called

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

### Requirement: Integrity stages fail-fast; enrichment stages degrade

`reconcileAndRegisterStepArtifacts` SHALL reconcile, then register, and the
sandbox-step body SHALL then `ArtifactRegistry.sync` the step's artifacts. Registration is fail-fast. A gate `err`
from `register` or a non-zero `externalFailed` MUST fail the registration, with the reason of the host or the per-file
failure detail. Then the sandbox-step body MUST remove the sandbox, mark the step failed, and throw, so that the
fail-fast cascade of the parent starts. If the gate `err` has `suspend: true`, the step MUST pause in place of the
failure, and it MUST register again after the resume, as the `work-pause`
capability describes. If the gate `err` is transient, the step MUST wait in `retrying` with the code of the outage, and it MUST register again after each delay. The schedule, a hold of a person, and an empty schedule act as for each other outage (see the work-pause spec). The agent of the step MUST NOT run again for it. The body MUST record how each registration ended. After a restart, it MUST obey that record, and it MUST NOT call `register` again for a registration that ended. The OSS `createNoopArtifactRegistry` returns `externalFailed: 0` and never
trips this.

The sandbox-step body MUST try the byte sync after each registration, also after a failed registration. Sync selects
only the rows that registration accepted (`artifact_id IS NOT NULL AND file_id IS NULL`). Thus a sync after a failed
registration uploads exactly those rows and reaches no rejected row. If the body does not do the sync, each accepted
artifact stays registered but not uploaded. A registration failure MUST stay the cause that the step fails on.

`ArtifactRegistry.sync` MUST be a notice, as the host-hooks capability describes. It MUST return
`ResultAsync<void, NoticeFailure>`. If `sync` gives an `err`, the body MUST log the reason at the error level, and the
outcome of the step MUST NOT change. A sync `err` MUST NOT replace a registration failure as the cause of the step
failure. The rows stay unsynced, thus `queryUnsyncedStepArtifacts` selects them again at a later sync of the step.

The enrichment stages — file-metadata generation, step-summary generation, and
vector indexing — SHALL run under `safeRun`/`safeRunValue` so any single failure
degrades without failing the step.

Within the vector-index stage, degradation SHALL be per-item: each surviving
file description and the step summary SHALL be embedded and upserted under its
own failure boundary, so one rejected input costs only its own index entry and
every remaining item is still attempted. Index setup (ensuring the search index
exists and constructing the store) SHALL remain all-or-nothing — a setup failure
degrades the whole stage. Each per-item failure SHALL be logged with the item's
id and input text length, and when at least one item fails the stage SHALL log a
summary carrying the counts of items indexed and items failed — a partial index
returns fewer search hits rather than an error, so the logged counts are the
only signal that degradation occurred.

#### Scenario: An output rejection fails the step

- **WHEN** `reconcileAndRegisterStepArtifacts` gets `externalFailed > 0` from registration
- **THEN** the registration fails with the per-file detail, and the body marks the step failed

#### Scenario: A rejection that orphans nothing does not fail the step

- **GIVEN** a step whose outputs all registered and whose only rejection is a file no activity references
- **WHEN** `reconcileAndRegisterStepArtifacts` runs
- **THEN** `externalFailed` is `0`, the rejection is logged with its path and reason, and the step completes with its artifacts synced

#### Scenario: Registered bytes sync even when registration fails

- **GIVEN** registration that accepted most of the step's artifacts and failed on a rejected output
- **WHEN** the sandbox-step body gets the failure
- **THEN** the body still tries `ArtifactRegistry.sync`, the sync uploads the accepted rows, and the step fails with the registration failure as its cause

#### Scenario: A register err fails the step

- **GIVEN** a registry whose `register` gives `errAsync({ reason: "r", suspend: false })`
- **WHEN** the sandbox-step body registers the artifacts of the step
- **THEN** the body still tries `ArtifactRegistry.sync`
- **AND** the step fails with the reason `r` as its cause

#### Scenario: A register err with suspend suspends the step

- **GIVEN** a registry whose `register` gives `errAsync({ reason: "r", suspend: true })`, and then `ok`
- **WHEN** the sandbox-step body registers the artifacts of the step, and the user resumes the run
- **THEN** the step pauses with the cause `host` and the reason `r`, and it does not fail
- **AND** after the resume, the body calls `register` again, and the step completes

#### Scenario: An outage of the storage at the end of a step

- **GIVEN** a registry whose `register` gives `errAsync({ reason: "r", suspend: false, transient: true, code: "storage_unavailable" })` two times, and then `ok`
- **WHEN** the sandbox-step body registers the artifacts of the step
- **THEN** the step waits in `retrying` with the cause `{ kind: "host", reason: "storage_unavailable" }`, with the attempt 0 and then the attempt 1
- **AND** the step completes with no person, and its agent makes no more model request

#### Scenario: A restart during the wait of a registration

- **GIVEN** a step that waits because the host refused its registration, with `transient` or with `suspend`
- **WHEN** the host process restarts, and the registry answers again
- **THEN** the step keeps its wait, and it completes after the wait
- **AND** the agent does not run again

#### Scenario: A restart after a registration that passed

- **GIVEN** a step whose registration passed, and that did not complete yet
- **WHEN** the host process restarts, and the registry now refuses with `suspend` or with `transient`
- **THEN** the step completes with the recorded files that the host did not store
- **AND** the body does not call `register` again

#### Scenario: A restart after a registration that failed

- **GIVEN** a step whose registration failed with no wait, and that did not end yet
- **WHEN** the host process restarts, and the registry now accepts the files
- **THEN** the step fails, and the body does not call `register` again

#### Scenario: A person holds and resumes the wait for the storage

- **GIVEN** a step that waits in `retrying` for its registration with the attempt 1
- **WHEN** a person holds the run and later resumes it, and the registry gives a transient refusal again
- **THEN** the step waits in `retrying` with the attempt 0

#### Scenario: A sync err does not fail the step

- **GIVEN** registration that accepted each output, and a `sync` that gives `errAsync({ reason: "s" })`
- **WHEN** the sandbox-step body syncs the artifacts of the step
- **THEN** the body logs the reason `s` at the error level, and the step completes
- **AND** `queryUnsyncedStepArtifacts` still selects the accepted rows

#### Scenario: A sync err keeps the registration failure as the cause

- **GIVEN** registration that failed, and a `sync` that gives an `err`
- **WHEN** the sandbox-step body gets the two failures
- **THEN** the step fails with the registration failure as its cause
- **AND** the body logs the reason of the sync `err` at the error level

#### Scenario: A degraded enrichment stage does not fail the step

- **WHEN** vector indexing throws while indexing a step's outputs
- **THEN** the failure is logged and swallowed and the step still completes

#### Scenario: One rejected input costs only its own entry

- **WHEN** embedding one file description fails while the step has other file descriptions and a summary
- **THEN** every other file description and the summary are still embedded and upserted, and the step completes

#### Scenario: Partial indexing is observable in the logs

- **WHEN** at least one item fails to index while others succeed
- **THEN** each failed item is logged with its id and text length, and a summary log reports the indexed and failed counts

#### Scenario: Index setup failure degrades the whole stage

- **WHEN** ensuring the search index exists fails before any item is indexed
- **THEN** the stage logs the failure and indexes nothing, and the step still completes

## ADDED Requirements

### Requirement: The next agents know the files that are not stored

A file of `notCounted` MUST NOT stop a step. A rejection in `failed` still fails it. The row of the step MUST keep the list `notStored` of its registration, thus a run that reuses the step still has it.

The briefing of each step that depends on the step MUST name these files with the sentence of the registry, and it MUST say that the agent decides: go on, make the file again, or report that it cannot work. When the lists of the dependencies hold more than 100 files together, the briefing MUST name the first 100 and count the others of these lists. A step with no such file MUST add nothing to the briefing.

The run agent MUST get the same files with the event of the step, because it can ask the person. The event of such a step MUST NOT replace, or be replaced by, the event of another step.

#### Scenario: The next step reads the note

- **GIVEN** a completed step `t1` whose registry gave `notCounted: [{ path: "runs/r/t1/work/a.csv", error: "The file is a link to a place outside of the step." }]`
- **WHEN** the run starts `t2`, which depends on `t1`
- **THEN** the first message of `t2` names `runs/r/t1/work/a.csv` with that sentence, and says that the agent decides

#### Scenario: A retry reuses the step

- **GIVEN** a retry of a run that reuses the completed step `t1`
- **WHEN** the new run starts `t2`
- **THEN** the first message of `t2` names the same file
- **AND** the item of the end of the steps names it for the run agent of the new run

#### Scenario: The run agent reads the note

- **GIVEN** two steps that submit, where only the first has a file that is not stored
- **WHEN** the run agent takes its items
- **THEN** it reads the file and the sentence of the first step, and the submit of the second step

#### Scenario: Each file is stored

- **WHEN** a step completes and its registry gives no `notCounted`
- **THEN** the briefing of the next step and the item of the run agent hold no note

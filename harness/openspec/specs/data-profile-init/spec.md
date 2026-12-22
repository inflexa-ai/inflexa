# data-profile-init Specification

## Purpose

Define the data-profile workflow — the per-analysis pass that characterizes the
input files so downstream planning has a real data context to reason over. The
workflow runs the `data-profiler` sandbox agent inside a DBOS-durable body, then
indexes the profile into the analysis vector store, and stores a result snapshot
in the `data_profile_status` ledger.

**Input materialization is the embedder's responsibility, not core's.** The
harness is a host-agnostic library whose every embedder wires its seams at a
composition root, and input staging differs by embedder — a hosted service
downloads from object storage; the CLI copies or links local files. Staging is
therefore a precondition the caller establishes *before* invoking core, not a
capability core invokes: the harness holds no stager and declares no staging
seam, and no core code calls stage. The workflow body assumes the
`data/inputs/` tree is already populated and scans that tree — it never downloads.
The embedder hands a `StagedInputSummary` in `DataProfileWorkflowInput.inputSummary`:
the file count, the total bytes, and the input signature that the embedder computes
with `computeInputSignature`. The summary has a fixed width, thus the DBOS workflow
input does not grow with the file count. Because inputs are
immutable and staged exactly once before the run starts, staging need not be a
durable step — a run recovered on another pod finds the tree already present. A
staging failure is a caller-side condition: the caller marks the profile failed
and never triggers the workflow, so nothing is authorized and nothing must be
revoked.

The agent delivers its result exclusively through a terminal `submit_profile`
tool, run via `runWithSalvage` (see the harness-agent-loop spec); the tool input
is validated against `ProfileSubmissionSchema`, so there is no message-text JSON
parsing. The profiler sandbox has a small fixed size, and the dataset's
`domain`/`subtype` are free-form strings, not a fixed enum.

## Requirements

### Requirement: Core profiles an already-staged input tree

The workflow body SHALL assume the `data/inputs/` tree is already populated and
SHALL profile the files of that tree. The workflow input SHALL carry the
`StagedInputSummary` in `DataProfileWorkflowInput.inputSummary`, and not one entry
for each file. The harness SHALL hold no stager and declare no staging seam, and the
body SHALL NOT download input files. When the summary counts zero files the body
SHALL complete the profile as a no-op without starting a sandbox.

#### Scenario: Body profiles the staged tree without downloading

- **WHEN** the body runs with an `inputSummary` whose `count` is not zero
- **THEN** it scans and profiles the staged tree and performs no download

#### Scenario: An empty input set completes as a no-op

- **WHEN** the body runs with an `inputSummary` whose `count` is zero
- **THEN** it marks the profile completed, revokes the run authorization, and starts no sandbox

### Requirement: The staged-input manifest carries the size and mtime of each file

Every `StagedInput` of the embedder's manifest SHALL carry `mtimeMs: number` — the
source file's last-modification time in epoch milliseconds — alongside `size`. It carries no
content hash: staging reads no file content. Together `(fileId, size, mtimeMs)` feed the
kept-files `inputSignature` that the embedder computes with `computeInputSignature` and hands to
the trigger in the `StagedInputSummary`. A completed profile persists it verbatim: the audit
record of which bytes the profile covered. Nothing compares it against a later manifest
(see the data-profile-rerun spec).

`mtimeMs` SHALL be a value the embedder already holds when it produces the manifest: the CLI reads it
from the `stat` it performs to record `size`; a managed service supplies the object store's
last-modified epoch. The harness treats it, like `fileId`/`key`/`mountName`, as an opaque label — it
never interprets, compares, or validates it, and it never reads the source filesystem.

#### Scenario: The manifest element carries size and mtime

- **WHEN** an embedder constructs a `StagedInput` for a source file
- **THEN** the element SHALL carry the file's `size` in bytes and its `mtimeMs` in epoch milliseconds

#### Scenario: The harness does not interpret the signature

- **WHEN** the data-profile workflow consumes an `inputSummary`
- **THEN** it SHALL persist its `signature` verbatim as the input signature of the completed result
- **AND** it SHALL NOT stat the source file, compare mtimes, or reject a summary on the basis of them

### Requirement: The profiler's output is bounded by the menu, not by file count

The submission schema SHALL bound each list that the agent writes: the notes, the members of a group, the paths, the values of a slot, and the variations. No field that an agent writes SHALL grow with the count of the input files. A submission past a bound SHALL be an error that the agent corrects, never a silent cut.

#### Scenario: An over-long output is refused, not truncated

- **WHEN** the agent submits more notes than the schema permits
- **THEN** `submit_profile` rejects the input as invalid, and the agent can submit again

#### Scenario: A large tree yields a small submission

- **GIVEN** a drive of thousands of files that form a handful of sets
- **WHEN** the agent submits its profile
- **THEN** the submission carries a handful of notes

### Requirement: The profile run carries the farm-extension seam

The deps bag of the profiler MUST carry the farm-extension seam when the
embedder binds one. The always-on substrate then attaches `link_packages`,
per the harness-sandbox-agents requirement. Thus the profiler links a reader
that the farm does not hold yet. An unbound seam keeps the current shape: no
link tool, and no error.

#### Scenario: The profiler links a reader before the first plan

- **GIVEN** a new analysis whose farm holds no packages, and a bound farm-extension seam
- **WHEN** the profiler meets an input that its scripts cannot read
- **THEN** it links the reader with `link_packages`, and the profile continues

#### Scenario: An unbound seam changes nothing

- **GIVEN** an embedder that binds no farm-extension seam
- **WHEN** the profile runs
- **THEN** the profiler has no `link_packages`, and the composition does not throw

### Requirement: The profile trigger and the profile run give their outcome as a Result

`runDataProfile` MUST return `ResultAsync<void, DataProfileStartError>`. `DataProfileStartError` MUST have two
variants:

- `refused`, with the `reason` and the `suspend` flag of the host.
- `start_failed`, with the `cause` of the failed start.

If `authorize` gives an `err`, `runDataProfile` MUST set the claimed row to `failed`, as the gate requirement
describes. Then it MUST give the `refused` variant. If the start of the workflow fails, `runDataProfile` MUST set the
claimed row to `failed` with a bounded reason. Then it MUST give the `start_failed` variant. It MUST NOT reject for
either variant.

If the promise of `authorize` rejects, that is a defect of the host. `runDataProfile` MUST set the claimed row to
`failed`, and the rejection MUST pass through with no change.

`triggerDataProfile` MUST return `ResultAsync<DataProfileTriggerResult, DbError>`. Each outcome of
`DataProfileTriggerResult` MUST be an `ok` value, and that includes `"failed"`. A failed ledger read, a failed claim,
or a failed empty-set stamp MUST be the `err`. The trigger MUST NOT wait for the dispatch after a claim. The dispatch
settles its own row. Thus a refusal or a failed start after a claim shows on the ledger only.

#### Scenario: A refused run gives the refusal after it fails the row

- **GIVEN** a profile row that `tryRetryDataProfile` claimed, and a `RunAuthorizer` whose `authorize` gives an `err` with the reason `"no_funds"` and `suspend: false`
- **WHEN** the caller calls `runDataProfile`
- **THEN** it gives an `err` of the variant `refused` with the reason `"no_funds"` and `suspend: false`
- **AND** the profile row is `failed` with the reason `"no_funds"`

#### Scenario: A failed start gives the cause after it fails the row

- **GIVEN** a profile row that `tryRetryDataProfile` claimed, and a DBOS runtime that does not start the workflow
- **WHEN** the caller calls `runDataProfile`
- **THEN** it gives an `err` of the variant `start_failed`
- **AND** the profile row is `failed`

#### Scenario: A ledger fault of the trigger is an err

- **GIVEN** a ledger connection whose read fails
- **WHEN** the caller calls `triggerDataProfile`
- **THEN** it gives an `err` with the `DbError` of the read, and not the outcome `"failed"`

#### Scenario: A refusal after a claim of the trigger shows on the ledger

- **GIVEN** a seeded `pending` profile row, and a `RunAuthorizer` whose `authorize` gives an `err`
- **WHEN** the caller calls `triggerDataProfile`
- **THEN** it gives `ok("started")`
- **AND** the profile row then reaches `failed` with the reason of the host

### Requirement: The data profiler delivers its result through submit_profile

The body MUST run the `data-profiler` agent with a `submit_profile` tool. The result of the agent MUST arrive only through that tool. The body MUST NOT read a result from the message text of the agent.

The submission MUST carry the notes, the summary, the organism or null, and what varies. The profile takes no context of a user: a source of the organism MUST be a part of the data.

#### Scenario: Membership is computed, not declared

- **WHEN** the agent submits a group of a detected set
- **THEN** the resolution computes the members and the count of the group
- **AND** the submission schema carries no count field

### Requirement: submit_profile checks one submission and does not end the run

`submit_profile` MUST resolve one submission against the scan. A submission that resolves with no error and leaves no kept file unclaimed MUST be accepted. Otherwise the tool MUST give back the resolution errors. A repair is a full resubmit. The tool keeps no count of submissions, and it does not end the run.

#### Scenario: A failed resolution gets its errors

- **WHEN** a submission fails resolution
- **THEN** the tool gives back the errors, and the agent can submit a full replacement

### Requirement: The workflow resolves the last submission

After the run, the body MUST take the last accepted submission. With no accepted submission, it MUST resolve the last submission as final: a contested file sweeps. With no submission after the salvage request, the body MUST fail the profile and revoke the run authorization.

The agent and its salvage request MUST also have the shared `report` tool. A `report` call ends the run. With no accepted submission, the body MUST fail the profile with the reason of the report, and MUST NOT resolve a submission.

#### Scenario: The final sweep after the run

- **GIVEN** a run whose last submission still has an overlap
- **WHEN** the run ends
- **THEN** the body resolves that submission as final, and a contested file sweeps

#### Scenario: Agent never submits

- **WHEN** the run and its salvage request end with no submission
- **THEN** the body fails the profile with an error and revokes the run authorization

#### Scenario: The agent reports a problem

- **WHEN** the agent calls `report` and no submission is accepted
- **THEN** the body fails the profile with the reason of the report and revokes the run authorization
- **AND** the body records no profile

### Requirement: A wholly quarantined tree needs no agent

A tree that the scan kept nothing of MUST NOT reach the agent. The body MUST complete on the census that it already holds: zero groups, with the full quarantine accounting and its reasons.

#### Scenario: A wholly quarantined tree

- **GIVEN** staged inputs that the scan quarantines in full
- **THEN** the body completes the profile with no groups and the full quarantine accounting, and it starts no sandbox and calls no model
- **AND** `inspect_data_profile` serves its structure scope as available

### Requirement: The profile trigger starts its workflow through the run launcher

`triggerDataProfile` and `runDataProfile` MUST start the profile workflow through the `RunLauncher` of their deps, and never through `DBOS.startWorkflow`. A tool call of a chat turn runs in a step of the turn workflow, and DBOS refuses a workflow start inside a step. The launcher enqueues the workflow inside a workflow, and starts it elsewhere. The id of the profile workflow does not change.

#### Scenario: A tool call of a turn starts the profile

- **GIVEN** a profile row that a claim moved to `running`
- **WHEN** a step of a workflow calls `runDataProfile`
- **THEN** the profile workflow starts, the call gives `ok`, and the row stays `running`

### Requirement: The profile trigger authorizes the profile through a gate

`triggerDataProfile` and `runDataProfile` MUST authorize the profile run through
`RunAuthorizer.authorize` before they start the workflow. `authorize` is a gate
(see the `host-hooks` capability). It gives a refusal as an `err` value, and it
never throws. If `authorize` gives an `err`, the trigger MUST NOT start the
workflow. The trigger MUST set the claimed profile row to `failed`, with the reason
of the host as the failure reason. Thus the row does not stay `running`.

For each value of `suspend`, the trigger MUST NOT mark the analysis. No work
exists yet, thus the refusal does not pause (see the `work-pause` capability).

#### Scenario: A refused authorization starts no profile workflow

- **GIVEN** a `RunAuthorizer` whose `authorize` gives an `err` with `suspend: false`
- **WHEN** `triggerDataProfile` claims the profile row
- **THEN** no data-profile workflow starts, and the profile row reaches `failed` with the reason of the host
- **AND** the analysis status does not change

#### Scenario: A refused authorization with a suspension fails the row

- **GIVEN** a `RunAuthorizer` whose `authorize` gives an `err` with `suspend: true`
- **WHEN** `triggerDataProfile` claims the profile row
- **THEN** no data-profile workflow starts, and the profile row reaches `failed` with the reason of the host
- **AND** the analysis status does not change

### Requirement: The profile pauses in place

The data-profile body MUST pause for each cause of the `work-pause` capability that a model request of the profiler gives. During the pause, the profile row MUST stay `running`, and after the resume, the body MUST send the request again.

A refused spawn with the suspend flag MUST pause the lease workflow of the profile, under the work of the profile. The `acquire_sandbox` call of the agent MUST continue to wait, and the profile row MUST stay `running`. A refused spawn with no suspend flag MUST reach the agent as the error of its call with the reason of the host, and it MUST NOT end the profile.

The body MUST NOT mark the analysis for a pause, and it MUST NOT revoke the run authorization for a pause. A failure
with no cause of a pause takes the failure path of the profile.

#### Scenario: A suspend error from the profiler model pauses the profile

- **GIVEN** a model request of the profiler agent that fails with a provider error of kind `suspend` and the reason `"budget_exceeded"`
- **WHEN** the body gets the error
- **THEN** the body waits in `paused` with the cause `host` and the reason `"budget_exceeded"`
- **AND** the profile row stays `running`, and the workflow stays active

#### Scenario: A refused spawn with a suspension pauses the profile

- **GIVEN** a `resolveSandboxLabels` hook that gives an `err` with `suspend: true`
- **WHEN** the profiler agent calls `acquire_sandbox`
- **THEN** no sandbox starts, and the lease workflow waits in `paused` under the profile with the reason of the host
- **AND** the call waits, and the profile row stays `running`

#### Scenario: A failure without a suspension fails the profile

- **GIVEN** a model request of the profiler agent that fails with an error that is no cause of a pause
- **WHEN** the body gets the error
- **THEN** the profile row reaches `failed`, and no pause starts

#### Scenario: A refused sandbox does not end the profile

- **GIVEN** a `resolveSandboxLabels` hook that gives an `err` with `suspend: false`
- **WHEN** the profiler agent calls `acquire_sandbox`, and then submits a profile from the files that the host read
- **THEN** the call gives the reason of the host, no sandbox and no pause starts, and the profile completes

### Requirement: A host stops the profile

The harness MUST export `stopDataProfile(deps, analysisId, workflowId)` and `DATA_PROFILE_STOPPED`, the error text `"Data profiling was stopped"`. The stop MUST end the profile workflow when it runs and when it waits in a pause. It MUST cancel the workflow, delete the rows of its pauses, and fail the profile row with the error `DATA_PROFILE_STOPPED`. The write MUST change only a `running` row. The stop MUST send the settled notice only when the write changed the row.

#### Scenario: A stop ends a paused profile

- **GIVEN** a profile whose spawn waits in `paused`
- **WHEN** a host stops the profile
- **THEN** the status of the profile workflow is `CANCELLED`
- **AND** the profile row is `failed` with the error `DATA_PROFILE_STOPPED`
- **AND** no row of a pause of the profile is left, and the active work of the analysis is empty
- **AND** the body revokes the run authorization with the reason `data-profile-stopped`

#### Scenario: A profile that settled first keeps its status

- **GIVEN** a profile row that is `completed`
- **WHEN** `stopDataProfile` runs for its workflow
- **THEN** the profile row stays `completed`, and no settled notice goes out

### Requirement: The body passes the cancel of a stop through

The body MUST pass the cancel of its workflow through its failure path, and it MUST NOT write the profile row for the cancel. The revoke of the run authorization and the teardown of the sandbox MUST stay in the body, which runs them on its way out, because only the body holds the run session. A retry of the profile can start from the `failed` row.

#### Scenario: A stopped profile can start again

- **GIVEN** a profile that a host stopped
- **WHEN** the embedder retries the profile
- **THEN** the retry claims the `failed` row, and a new profile workflow starts

### Requirement: The trigger records the person of a profile

`cortex_analysis_state` MUST carry a nullable `data_profile_user_id`, the person of the latest profile attempt. Each claim of a profile MUST set it to null in its claim update. After `RunAuthorizer.authorize` gives the run session, the dispatch MUST write the `identity.user` of that session to the column. The write MUST come before the start of the workflow.

The write MUST change only a row that is `running`. A clear of the profile MUST set the user to null. The completion of an analysis with no input files MUST also set the user to null. A failed write of the user MUST go to the log, and the profile MUST continue with a null user. A refused authorization MUST leave a null user. A versioned migration MUST add the column, and a row that the migration finds MUST keep a null value.

#### Scenario: A started profile names its person

- **GIVEN** a run authorizer that gives a run session with the `identity.user` `u1`
- **WHEN** the trigger claims and starts the profile of an analysis
- **THEN** the profile row holds `data_profile_user_id` `u1`

#### Scenario: A clear of the profile clears its person

- **GIVEN** a completed profile of `u1`
- **WHEN** the host clears the profile
- **THEN** the profile row holds a null `data_profile_user_id`

#### Scenario: A new claim clears the earlier person

- **GIVEN** a completed profile of `u1`
- **WHEN** a rerun claims the profile, and the authorization refuses it
- **THEN** the profile row holds a null `data_profile_user_id`

### Requirement: A variation names where it shows

A variation SHALL have a name and at least one place where it shows: a column of a file, or a varying position of a set. The harness SHALL compute the values and their count for each place. It SHALL read a column from one bounded prefix of the file, and it SHALL say when the values cover only that prefix. The header of a file, the values of its column, and the column names in the file index SHALL come from one reader of the table. A record that the prefix cuts SHALL give no value. A table with a record of another width than its header SHALL keep its column names and SHALL give no values.

#### Scenario: A column of a sample sheet

- **GIVEN** a CSV sheet with a column `treatment` that holds `LPS` and `vehicle`
- **WHEN** the agent submits the variation `treatment` with that column
- **THEN** the stored variation carries the two values, which the host read

#### Scenario: A table with a record of another width

- **GIVEN** a CSV file whose header has two names and one of whose records has three cells
- **WHEN** the agent names a column of it
- **THEN** the tool says that the host cannot read the file as a table, and the header of the file still gives the two names

#### Scenario: A column that is not there

- **WHEN** the agent names a column that the header of the table does not hold
- **THEN** the tool gives an error that names the columns of the table, and it accepts nothing

#### Scenario: A column in a file that the host cannot read

- **WHEN** the agent names a column of an h5ad file
- **THEN** the submission is accepted, and the stored place says that the host has no values

#### Scenario: A position of a file name

- **GIVEN** a set of 3,000 files over 1,000 subjects and 3 visits
- **WHEN** the agent submits the variation `visit` with that slot
- **THEN** the stored variation carries the count 3 and the values

### Requirement: Each completed profile gives its counters

Each completed profile SHALL emit one structured log event with the unclassified files, the contested files, the items of the kind `other`, and the repair rounds, also when it had nothing to group.

#### Scenario: An empty input set

- **WHEN** a profile completes with no input file
- **THEN** one event with its counters goes to the log

### Requirement: Only the agent of a profile starts a sandbox

The body of a profile MUST NOT acquire a lease. The profiler agent starts with no sandbox, and it acquires the lease with `acquire_sandbox` when it needs a command that the host tools cannot do. The first message of the agent MUST say that no sandbox is held, and the size that the agent can acquire. The size of a profile MUST be `DATA_PROFILE_RESOURCES`, `{ cpu: 2, memoryGb: 4 }`, and it MUST NOT depend on the input bytes or on the size that the agent asks for. The lease key is the id of the profile workflow. The body MUST release the lease at the end of the profile, also after a failure.

The body reads the header of one file of each set, of each single file up to a bound, and of each file that gave a header to the earlier profile, in the host. It reads them before a replay, because a file can change in place. A header that the host cannot read (an HDF5-family container, a PDF) MUST carry the reason, and it MUST tell the agent to acquire a sandbox for that file.

The header readouts run in the body, not in a step. One step MUST record that they start, and one step MUST record their result. A recovery that finds the recorded result MUST use it. A recovery that finds only the recorded start MUST NOT run the Parquet readout in the host again, and the header of the Parquet file then carries the reason `readout skipped after a restart: acquire a sandbox to read this file`.

#### Scenario: A profile of host-readable inputs leases no sandbox

- **GIVEN** a staged tree of a CSV table, a text file, a VCF file, a BAM file, and a Parquet file
- **WHEN** the body profiles the tree
- **THEN** the body acquires no lease
- **AND** the header of each of these files carries the fields that the host read
- **AND** the first message of the profiler says that no sandbox is held

#### Scenario: A profile with an HDF5 input leases no sandbox by itself

- **GIVEN** a staged tree that holds an h5ad file and a CSV table
- **WHEN** the body profiles the tree, and the agent submits with no command
- **THEN** no lease was acquired
- **AND** the header of the h5ad file says that the host cannot read it, and that a sandbox can

#### Scenario: A recovery skips the Parquet readout in the host

- **GIVEN** a profile workflow with a Parquet input and a CSV table that stopped during its header readouts, before their result was recorded
- **WHEN** the workflow recovers
- **THEN** the body does not read the Parquet file in the host, and its header carries the reason `readout skipped after a restart: acquire a sandbox to read this file`
- **AND** the header of the CSV table carries the fields that the host read

#### Scenario: A recovery after the readouts keeps the first message

- **GIVEN** a profile workflow with a Parquet input that stopped after the result of its header readouts was recorded
- **WHEN** the workflow recovers
- **THEN** the first message of the profiler is the same as in the first run, with the Parquet header that the first run read

#### Scenario: The profiler agent acquires a sandbox for a command

- **WHEN** the profiler agent calls `execute_command` with no sandbox
- **THEN** the call gives an error that tells the agent to call `acquire_sandbox`
- **AND** after `acquire_sandbox`, the command runs on the lease of the profile

#### Scenario: A failed profile releases its lease

- **WHEN** the profile reaches `failed` after the agent acquired its lease
- **THEN** the body releases the lease, and the machine goes away

### Requirement: A completed profile is stored and indexed

On success the body SHALL write the rows of the profile into the file index of the project, and store the result in the ledger of the profile. A text that the store refuses (a NUL, or a half of a surrogate pair after a cut) SHALL go from the stored text, and it SHALL NOT fail the write. The scratch of the profiler SHALL be confined to `runs/data-profile/profile`.

The body MUST revoke the run authorization on each terminal path: success, no-op, failure, and a cancel. A pause is not a terminal path (see "The profile pauses in place"). On a cancel, the body revokes and then passes the cancel through (see "A host stops the profile"). `RunAuthorizer.revoke` is a notice (see the `host-hooks` capability). If `revoke` gives an `err`, the body MUST log the reason at the error level. The terminal outcome of the profile MUST NOT change.

The body SHALL write one row for each group (`input-group`), one for each variation (`input-dimension`), and one for each file or dataset with a note (`input`). It SHALL NOT write a row for a member that has no note of its own. The text of a row SHALL come from the note and the facts, with no model call. The row of a variation SHALL name a column with the count of its values, and it SHALL NOT hold a cell of the file. Two rows SHALL NOT share a key. A write SHALL replace the rows that the earlier profile of the same owner wrote, and it SHALL touch no row of another writer. The embedding and the write SHALL go in batches.

#### Scenario: One hit for many equal files

- **GIVEN** a drive with 3,000 files of one pattern, and a table with a note
- **WHEN** the body writes the rows of the profile
- **THEN** the index holds one row for the group and one row for the table, and no row for a member of the group

#### Scenario: A renamed group leaves no stale entry

- **GIVEN** an indexed profile
- **WHEN** the next profile gives a group another name
- **THEN** the index holds the row of the new name and not the old one
- **AND** the rows of step outputs, summaries, and syntheses remain

#### Scenario: Authorization revoked on failure

- **WHEN** the body throws after the run is authorized
- **THEN** it marks the profile failed and revokes the run authorization

#### Scenario: A revoke failure does not change a completed profile

- **GIVEN** a `RunAuthorizer` whose `revoke` gives an `err`
- **WHEN** the body completes a profile
- **THEN** the profile row stays `completed`, and the body emits `Profile complete` and no `failed` activity
- **AND** the body logs the reason of the `err` at the error level

### Requirement: The stored profile keeps facts and notes apart

The stored result SHALL carry each note and each fact, with no loss:

- the items: each group, each file, and each dataset, with the facts of the host (the members, the files, the bytes, the formats, the varying positions, the missing companions, the header of one file) and the note of the agent, or none
- the overview of the agent, or none: the summary, the organism with its source and confidence, and what varies with where it shows
- the accounting of the files, the input signature, and the time

A fact SHALL NOT be a part of a note, and a note SHALL NOT be a part of the facts. The members of a group SHALL be stored by template, by the position and the values of a slot, or by path, thus a later scan can find them again. The result SHALL carry no record for each input file.

#### Scenario: The persisted record keeps facts and notes apart

- **WHEN** a submission resolves to groups and files
- **THEN** each stored item carries its computed facts and the submitted note
- **AND** no count, size, or format in the record came from the agent

#### Scenario: A companion gap is a fact

- **GIVEN** a group where some members lack an expected index file
- **WHEN** the record is written
- **THEN** the gap is in the facts of the item, and in no note

### Requirement: inspect_data_profile gives the profile in two scopes

No data-profile file SHALL exist in the workspace. The harness SHALL expose `inspect_data_profile`, which reads the rows of the index roots of the view when one of them holds a completed result, and the row of the analysis otherwise. A session of an index root scope reads its own index root only. The conversation agent and each sandbox agent SHALL hold the tool, and its description SHALL say that no profile file exists.

The tool SHALL be bounded. `scope: "overview"` (the default) gives the overview, the accounting, and the count of the items. `scope: "items"` gives a page of the items (`page`, `pageSize`, default 20, at most 100) with their facts and notes, and it states `total` and `hasMore`. Each path and each pattern SHALL be a path that the read tools take. With the index roots, the overview SHALL give one entry for each, with its id and its name, and `items` SHALL take the `indexRootId` of one.

Each lifecycle state SHALL be a result and not an error: `ready`, `stale`, `pending`, `failed`, `absent`. A `failed` state SHALL carry the recorded time or null, and an earlier result SHALL be served as `stale`. A stale reason SHALL be a fact of the ledger row: an attempt that runs, or an attempt that failed, over an earlier result. A changed input set SHALL NOT be a reason, because the tool holds no current input set.

#### Scenario: The items carry facts and notes

- **GIVEN** a completed profile
- **WHEN** an agent calls the tool with `scope: "items"`
- **THEN** it gets each item with its path or pattern, its counts, its header, and its note

#### Scenario: The count of items is not the size of the dataset

- **GIVEN** a profile with 2 items over 3,001 files
- **WHEN** an agent calls the tool
- **THEN** the result gives both numbers

#### Scenario: A changed input set is not reported as stale

- **GIVEN** a `completed` row whose seeded input set names files that the stored profile never covered
- **WHEN** an agent calls `inspect_data_profile`
- **THEN** it receives `state: "ready"` and no `staleReason`

#### Scenario: A re-profile in flight is reported as stale

- **GIVEN** a row whose status moved to `running` while an earlier result is still stored on it
- **WHEN** an agent calls `inspect_data_profile`
- **THEN** it receives `state: "stale"` with the earlier profile and a `staleReason` that names the attempt

#### Scenario: A surviving prior profile is served as stale, not failed

- **GIVEN** a profile row whose latest attempt failed but which still carries an earlier result
- **WHEN** an agent calls `inspect_data_profile`
- **THEN** it receives `state: "stale"` with a `staleReason` that names the failed attempt

#### Scenario: The source rows win over the analysis row

- **GIVEN** an analysis with a completed analysis profile, in a project with a completed profile of an index root of the view
- **WHEN** an agent calls `inspect_data_profile`
- **THEN** it receives the profiles of the index roots of the view

#### Scenario: The items of one index root

- **GIVEN** a view with the completed profiles of `src1` and `src2`
- **WHEN** an agent calls the tool with `scope: "items"` and `indexRootId: "src2"`
- **THEN** it receives the items of `src2` only

### Requirement: The agent decides the groups through the targets of its notes

The scan SHALL give observations: the sets, the slots with values, the formats, the headers, and the overlap between sets. The agent SHALL decide what is one group, and it SHALL express the decision only through the targets of its notes (see the file-notes spec). Its groups SHALL NOT have to match the sets of the scan: a group can hold several sets, or a part of one set.

#### Scenario: A set with two substrates becomes two groups

- **GIVEN** a set whose slot takes values that the agent sees as two kinds of data
- **WHEN** the agent submits a group for each value
- **THEN** the profile holds two items, and the harness computed the members of each

### Requirement: The shape of the stored profile is a strict contract

The type of the stored result SHALL be declared in the contracts of the package, beside the run literal of the profile, and a consumer SHALL import it without the ledger module. A field that each writer sets SHALL be required in the type, and an absent value SHALL be `null` or an empty list. The type SHALL declare no field of an earlier shape. A change of the shape SHALL clear the stored results in the same release, thus each stored result has the shape of its release.

#### Scenario: A consumer interprets a stored profile without the ledger

- **WHEN** a consumer imports the type of the stored profile
- **THEN** it gets it from the contracts, and it needs no module that reads the ledger row

#### Scenario: A profile of the earlier shape

- **GIVEN** a stored profile of the earlier shape
- **WHEN** the harness of this release migrates the state
- **THEN** the row holds no result, and the next trigger of the embedder profiles the files again

### Requirement: Each kept file is covered one time

The resolution SHALL cover each kept file one time: with a group, with a dataset, or with a note on the file itself. Two groups that hold one file SHALL be an error that goes back to the agent. A file that no note covers SHALL be an error too, except a file that the earlier profile left out when the agent describes only the new files. Such a file SHALL stay in the rest, also when the pattern of a kept group matches it, until a note on the file itself names it, and it SHALL NOT count as a file in two groups. The cost of a submission SHALL stay in proportion to the count of the files: a target that selects the same files again and again SHALL be an error. When the run ends with no accepted submission, the last submission with a valid form SHALL count, without its faults: a target that resolves to no file SHALL give no item, a variation with no place that resolves SHALL go, a file that is still in two groups SHALL leave both, and each file with no cover SHALL go into a visible rest with no note. A submission with an invalid form is no submission.

The accounting SHALL be computed: the kept files are the sum of the files of the items that no group holds, with the rest. The quarantined files SHALL have their own count with reasons. When the scan stopped at its limit of files, the accounting SHALL say so.

#### Scenario: An overlap goes back to the agent

- **WHEN** two submitted groups hold the same file
- **THEN** the tool gives an error that names the file, and it accepts nothing

#### Scenario: A still-contested file on the last round is swept, not awarded

- **GIVEN** a last submission whose groups still hold the same file twice
- **WHEN** the resolution completes
- **THEN** that file is in the rest and in neither group
- **AND** the accounting gives how many files were contested, with example paths

#### Scenario: A last submission with a wrong path

- **GIVEN** a last submission with a good note and a note on a path that does not exist
- **WHEN** the resolution completes
- **THEN** the profile holds the item of the good note and no item of the other one, and it completes

#### Scenario: Unclaimed files are visible

- **GIVEN** a last submission that covers none of a handful of files
- **WHEN** the resolution completes
- **THEN** those files are in the rest, and the accounting counts them

#### Scenario: The accounting sums

- **WHEN** a profile completes
- **THEN** the count of the kept files is the sum over the groups, the datasets, the files that no group holds, and the rest

### Requirement: The orientation gives each item with its path and its note

The orientation SHALL start with the summary, the organism, and the accounting: the kept files, the unclassified files, the quarantined files, and whether the scan covered the whole tree. No cut SHALL remove the accounting. Then it SHALL give each item, one line each: its path or its pattern, its count when it is more than one, its format, its kind, and its description. The columns of a table, the varying positions of a group, and the warning of a note SHALL follow the line of their item. Then it SHALL give what varies, with the values that the host found.

The rendering SHALL stay in one bound. When the bound is short, the descriptions SHALL be cut before an item goes, an item SHALL go whole, and the text SHALL say how many items it left out.

#### Scenario: Each item has a path that a step can open

- **GIVEN** a profile of a count table, a sample sheet, and a group of files
- **WHEN** the orientation renders
- **THEN** it gives the full path of the table and of the sheet, and the pattern of the group

#### Scenario: The accounting survives the cut

- **GIVEN** an orientation that is cut to its bound
- **WHEN** a consumer reads it
- **THEN** the accounting is present

#### Scenario: A warning rides with its item

- **GIVEN** a note with a warning
- **WHEN** the orientation renders
- **THEN** the warning stands below the line of its item

#### Scenario: What the bound removed is marked

- **GIVEN** a profile with more items than the bound holds
- **WHEN** the orientation renders
- **THEN** the text states how many items it does not show

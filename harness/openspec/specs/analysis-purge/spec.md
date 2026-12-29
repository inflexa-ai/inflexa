# analysis-purge Specification

## Purpose

Define what constitutes an analysis's persisted footprint in Postgres, and the
harness-owned operation that reclaims all of it. `purgeAnalysis(analysisId)` is
the single place that knows the footprint's extent, so no embedder enumerates
tables to delete an analysis.

The footprint is larger than the `cortex_*` ledgers. Measured on a live database,
an analysis's runs and their child step workflows hold roughly sixteen megabytes
of durability-engine step outputs against under two megabytes across every
analysis-keyed application table and the per-analysis vector index combined — the
sandbox agent transcripts and run-event streams live in the engine's ledger, not
in the harness's own tables. A purge that skipped them would reclaim a small
fraction of what it claims while destroying the only mapping that could ever
reach the rest, since `cortex_runs.run_id` *is* the parent workflow id. The
engine is reached through the `WorkflowPurger` seam, which keeps the durability
engine out of the state layer.

This spec covers the operation's coverage and ordering, the refusal it raises
before destroying anything, its idempotence and reporting, the precondition a
host owes it, and — stated as normative, so absent coverage is never mistaken
for delivered coverage — what it deliberately does not reach.

## Requirements

### Requirement: The harness owns a complete analysis purge

The harness SHALL expose `purgeAnalysis(analysisId)` as a host-agnostic operation that removes an analysis's entire persisted Postgres footprint, built via a dependency-injected factory closure over its construction deps (`Pool`, the workflow-purge seam, and an optional `Logger`) per the harness composition pattern. It SHALL be the single place that knows what an analysis's footprint is, so no embedder has to enumerate tables to delete an analysis. It SHALL take the `analysisId` alone — every keyed store and the analysis's dynamic vector-index name are derivable from it, so no caller supplies a slug, a run list, or a workflow id.

#### Scenario: A purged analysis leaves no analysis-keyed row

- **GIVEN** an analysis with threads, messages, artifacts, runs, step executions, plans, working memory, asks, ask grants, and analysis state
- **WHEN** `purgeAnalysis` completes successfully for it
- **THEN** no row keyed to that `analysis_id` remains in any of those tables

#### Scenario: The caller supplies only the analysis id

- **WHEN** a host purges an analysis
- **THEN** it passes the `analysisId` and nothing else, and the operation resolves every store and index name itself

### Requirement: Purge collects workflow identity before deleting the rows that carry it

`purgeAnalysis` MUST read the workflow ids of the analysis before it deletes the ledger rows that record them. Those rows are the only map from an analysis to its workflows. The purge MUST resolve these workflows:

- the run workflows from `cortex_runs.run_id`, which is the id of the parent workflow, with their descendants
- the workflow `end:{runId}` of each of these runs, which ends a paused run for its retry
- the data-profile workflows from the `dataprofile:{analysisId}:` id namespace
- the methods of its sandbox leases, with their descendants, from the `sandboxlease:{analysisId}:` id namespace

A method of a lease is not a descendant of the consumer of the lease, thus only its id namespace reaches it. A delete of `cortex_runs` before the purge reads its `run_id` values is a defect. It puts the largest part of the footprint out of reach for all time.

#### Scenario: Run identity is captured before the ledger is deleted

- **GIVEN** an analysis with recorded runs
- **WHEN** `purgeAnalysis` executes
- **THEN** the workflow ids are read from `cortex_runs` before those rows are removed, and the workflow footprint is reclaimed

#### Scenario: Data-profile workflows are reclaimed

- **GIVEN** an analysis that was profiled, producing workflows in the `dataprofile:{analysisId}:` id namespace
- **WHEN** `purgeAnalysis` completes successfully
- **THEN** those workflows and their dependent rows are gone

#### Scenario: The methods of a lease are reclaimed by its key

- **GIVEN** an analysis whose lease waits at its label gate
- **WHEN** `purgeAnalysis` completes successfully
- **THEN** the purge canceled the waiting method before it deleted the rows, and no method of the lease remains

#### Scenario: The workflow that ended a paused run is reclaimed

- **GIVEN** an analysis with a run that a retry ended
- **WHEN** `purgeAnalysis` completes successfully
- **THEN** the workflow `end:{runId}` of that run is gone

### Requirement: The workflow footprint is reached through an injected seam

`purgeAnalysis` SHALL reach the workflow ledger through an injected capability interface rather than importing the durability engine, preserving the quarantine that keeps engine imports out of the harness's state modules, tools, and loop. The seam SHALL expose cancellation and deletion of workflows by id (including descendants), and a lookup of the workflow ids within a given id namespace — the lookup belongs on the seam because resolving an analysis's data-profile workflows means querying the ledger, and a caller doing that itself would put the engine's schema back in the state layer the seam exists to keep clean. The harness SHALL ship a realization of it, and that realization SHALL NOT require a launched engine — a host may purge from a headless process that never launched the durable runtime, so the realization SHALL work over a supplied connection pool or system-database URL. An absent ledger SHALL read as nothing to purge rather than as a failure, since the engine creates its schema at first launch.

#### Scenario: State modules do not import the engine

- **WHEN** the purge module is inspected
- **THEN** it references only the seam interface, and no durability-engine import appears in it

#### Scenario: Purge works without a launched engine

- **GIVEN** a headless process holding a Postgres pool that never launched the durable runtime
- **WHEN** it purges an analysis
- **THEN** the workflow footprint is reclaimed and no "engine not launched" failure occurs

#### Scenario: An absent ledger is nothing to purge

- **GIVEN** a database in which the engine has never created its schema
- **WHEN** the seam is asked for a namespace lookup, a cancellation, or a deletion
- **THEN** each succeeds, reporting no ids found, nothing cancelled, and nothing deleted

#### Scenario: A broken ledger is a failure, not an empty one

- **GIVEN** a database where the engine's schema exists but its workflow table does not
- **WHEN** the seam is asked for a namespace lookup, a cancellation, or a deletion
- **THEN** each fails on the error channel, so a purge over a half-migrated ledger is never reported as one that reclaimed nothing

### Requirement: Purge cancels in-flight workflows before deleting them

`purgeAnalysis` SHALL cancel an analysis's workflows before deleting their ledger rows. Deleting the status row of a running workflow does not stop the executor running it, which would then continue writing and re-materialize rows behind the purge — reproducing the orphans the operation exists to remove. Cancellation failure for a workflow SHALL NOT be swallowed: the operation SHALL surface it rather than proceed to a delete whose completeness it can no longer claim.

#### Scenario: A running workflow is cancelled first

- **GIVEN** an analysis with a workflow still in flight
- **WHEN** `purgeAnalysis` runs
- **THEN** the workflow is cancelled before its ledger rows are deleted, and no rows for it reappear afterwards

#### Scenario: Cancellation failure stops the purge

- **GIVEN** a workflow that cannot be cancelled
- **WHEN** `purgeAnalysis` runs
- **THEN** it reports the failure and does not claim a completed purge

### Requirement: Purge is idempotent and reports what it reclaimed

`purgeAnalysis` SHALL succeed when invoked for an analysis that does not exist or has already been purged, treating absence as a normal outcome rather than an error. It SHALL return a `Result` carrying an outcome that reports what was reclaimed — at minimum the threads, messages, and workflows removed, and whether a vector index was dropped — so a host can tell a user what happened rather than asserting a fixed narrative. A failure SHALL be returned on the error channel and SHALL NOT be reported as a successful purge, since the whole purpose of the operation is a claim about what no longer exists.

#### Scenario: Purging an unknown analysis succeeds

- **GIVEN** an `analysisId` with no rows in any store
- **WHEN** `purgeAnalysis` is called
- **THEN** it succeeds and reports nothing reclaimed

#### Scenario: Purging twice succeeds

- **GIVEN** an analysis already purged
- **WHEN** `purgeAnalysis` is called again
- **THEN** it succeeds and reports nothing reclaimed

#### Scenario: A failure is not reported as success

- **GIVEN** a store that cannot be written during a purge
- **WHEN** `purgeAnalysis` runs
- **THEN** it returns an error naming the failure and does not report a completed purge

### Requirement: A refusal the purge can raise itself is raised before anything is destroyed

`purgeAnalysis` SHALL validate the `analysisId` before it cancels a workflow or deletes any row, and SHALL refuse the whole operation on the error channel when it does not conform. Raising that refusal from a later stage would answer with an error only after the workflows were cancelled, their ledger rows deleted, and every `cortex_*` row removed — and would answer the same way on every retry, because the id never changes, so an analysis whose footprint was in fact entirely reclaimed could never be reported purged.

The validated shape SHALL serve two purposes, and the requirement SHALL state both, because satisfying one of them incidentally is what makes the other fragile. First, the id derives the per-analysis vector-table name, which is interpolated into DDL, so the shape SHALL be one that is safe as a SQL identifier and SHALL bound its length against silent identifier truncation. Second, the id is embedded in the `dataprofile:{analysisId}:` namespace that the workflow lookup matches by prefix, so the shape SHALL exclude the namespace delimiter — without which a purge of one analysis would match another whose id extends it, and sweep that analysis's workflows into the cancel and the cascading delete.

#### Scenario: A refused identifier destroys nothing

- **GIVEN** an analysis id outside the permitted shape
- **WHEN** `purgeAnalysis` is called for it
- **THEN** it returns an error, and every one of the analysis's rows, its messages, and its workflow ledger rows remain

#### Scenario: An id carrying the namespace delimiter is refused

- **GIVEN** an analysis id containing the delimiter that separates the workflow id namespace from its payload
- **WHEN** `purgeAnalysis` is called for it
- **THEN** it refuses before any stage runs, so no other analysis whose id extends it can be reached

#### Scenario: An id whose derived table name exceeds the identifier limit is refused

- **GIVEN** an analysis id long enough that its derived vector-table name would be truncated by the database
- **WHEN** `purgeAnalysis` is called for it
- **THEN** it returns an error rather than dropping the table that the truncated name resolves to

### Requirement: Purge names what it does not reach

`purgeAnalysis` MUST NOT remove state that it cannot attribute to an analysis.
Its contract MUST state those exclusions, thus nobody mistakes an absent
coverage for a delivered coverage. It MUST NOT remove these items:

- the scheduled operational workflows (the sandbox reconciler and the
  notification sweep). They belong to no analysis, and they accumulate
  independently of each purge.
- the `messages` rows whose thread row is gone already. They carry no analysis
  attribution, and by construction nothing can reach them.
- the workspace files on disk, with the exec records of the sandboxes. The
  embedder owns their disposal.
- the provenance facts (`cortex_prov_events`). The log of the host is permanent,
  and these rows are the only memory of the numbers and of the event ids that it
  has. A fact that waits for the log keeps its content until the log has it. The
  purge empties the content of a fact that is a gap, and keeps its row.
- the id of the analysis (`cortex_purged_analyses`). The log can refuse a fact at
  any later time, and the refusal finds the id and keeps no content.
- the sandbox machines. The purge can run in a process with no sandbox
  backend. Thus it MUST mark each lease `released` and keep its row,
  and the sandbox reconciler removes the machine and then the row.

#### Scenario: Scheduled workflows survive a purge

- **GIVEN** scheduled operational workflows in the ledger alongside an analysis's workflows
- **WHEN** `purgeAnalysis` completes for that analysis
- **THEN** the scheduled workflows' rows remain

#### Scenario: Another entity's state survives a purge

- **GIVEN** a second analysis
- **WHEN** one analysis is purged
- **THEN** the second analysis retains every row

#### Scenario: Workspace files are untouched

- **GIVEN** an analysis with files in its workspace tree
- **WHEN** `purgeAnalysis` completes
- **THEN** the files on disk are unchanged and the host remains responsible for their disposal

#### Scenario: The reconciler removes the machine of a purged lease

- **GIVEN** an analysis whose step holds a lease with a live machine
- **WHEN** `purgeAnalysis` completes, and the sandbox reconciler then runs
- **THEN** the machine goes away, and then the lease has no row

#### Scenario: The provenance facts survive a purge

- **GIVEN** an analysis with facts that the log has, and a fact that waits
- **WHEN** `purgeAnalysis` completes for that analysis
- **THEN** each row stays with its number, and the numbers of later facts continue from the highest one

### Requirement: The message delete runs ahead of the thread delete that can cascade

`purgeAnalysis` SHALL delete an analysis's `messages` rows before it deletes its `cortex_analysis_threads` rows, and SHALL reach the messages by joining through the thread rows. `cortex_analysis_threads` carries a self-reference (`parent_thread_id`) with `ON DELETE CASCADE`, so removing any thread row also removes its whole subtree — including rows the delete's own predicate never named, at any depth. A thread delete that ran first would therefore let the cascade drop a descendant whose transcript is still on disk.

Such messages are unrecoverable, not merely late. `messages` carries no foreign key to `cortex_analysis_threads`, and the join through that table is the only route from an analysis to its messages, so a row whose thread is gone belongs to no analysis and no later reclamation of any scope reaches it.

The single-statement form of the thread delete is not what prevents this. A parent-only delete under `ON DELETE CASCADE` succeeds and takes the subtree with it rather than raising a referential error, so no statement shape makes the wrong order safe. Only the ordering does.

#### Scenario: A three-generation thread structure is fully reclaimed

- **GIVEN** an analysis holding a conversation thread, a child of it, and a child of that child, each carrying messages
- **WHEN** `purgeAnalysis` completes successfully
- **THEN** no `cortex_analysis_threads` row and no `messages` row remains for any of the three

#### Scenario: A cascade cannot outrun the message delete

- **GIVEN** an analysis whose child threads would be removed by the cascade when their parent row is deleted
- **WHEN** `purgeAnalysis` runs
- **THEN** every one of those threads' messages is already deleted before any thread row is removed

### Requirement: Purge covers the analysis-keyed tables and the workflow footprint

`purgeAnalysis` MUST remove this footprint:

- the analysis rows of `cortex_analysis_state`, `cortex_outputs`, `cortex_file_notes`, `cortex_group_notes`, `cortex_runs`, `cortex_step_executions`, `cortex_plans`, `cortex_report_versions`, `cortex_analysis_threads`, `cortex_working_memory`, `cortex_applied_memory_edits`, `cortex_asks`, `cortex_ask_grants`, `cortex_tool_outputs`, `cortex_memory_embeddings`, `cortex_memory_links`, `cortex_memory_entries`, `cortex_memory_writes`, and `cortex_workbench_states`
- the `messages` rows of each thread of the analysis
- the `cortex_message_ids` rows of each thread of the analysis
- the `cortex_thread_turns` rows of each thread of the analysis
- the words that the steps, the runs, and the chats of the analysis wrote on the key of a file
- the record of the project of the analysis in `cortex_analysis_projects`
- the DBOS workflow footprint of the analysis, which includes the methods of its sandbox leases

`purgeAnalysis` MUST NOT delete the words that the profile of an index root wrote, also on the key of an output of the analysis. It MUST NOT delete any row of `cortex_user_memory`, because user preferences are scoped to `(orgId, userId)` and transcend individual analyses.

The purge reaches the recorded message ids and the turn records through the thread rows, the same as the messages. Thus it MUST delete them before it deletes the thread rows, for the reason that the delete order of the messages gives.

The purge reaches the kept tool outputs by their own `analysis_id`, with no join through the thread rows. Thus it removes the kept texts of each thread and of each run of the analysis.

Coverage of the workflow footprint is normative, and it is not optional. The DBOS rows carry the sandbox agent transcripts and the run-event stream, and they are the largest share of the stored bytes. Thus a purge that omits them reclaims a small fraction, but it still shows itself as final.

#### Scenario: Analysis memory rows are deleted while user preferences stay

- **GIVEN** an analysis with rows in `cortex_memory_entries`, `cortex_memory_links`, `cortex_memory_embeddings`, and `cortex_memory_writes`, plus a user preference in `cortex_user_memory`
- **WHEN** `purgeAnalysis` completes successfully for the analysis
- **THEN** all analysis memory rows for that `analysis_id` are deleted, and the `cortex_user_memory` row remains untouched

#### Scenario: The items and the notes of the analysis are deleted

- **GIVEN** an analysis with items and notes, and a second analysis of the same project with items and notes
- **WHEN** `purgeAnalysis` completes successfully for the first analysis
- **THEN** no item, no note, and no record of the first analysis remains, and those of the second analysis stay

#### Scenario: An absent vector table is not an error

- **GIVEN** an analysis that never had a workspace index table
- **WHEN** `purgeAnalysis` runs
- **THEN** it succeeds, and it reports no vector index dropped

#### Scenario: Messages are reached through the analysis's threads

- **GIVEN** an analysis with some threads, each with messages
- **WHEN** `purgeAnalysis` completes successfully
- **THEN** no `messages` row remains for any of those threads

#### Scenario: Recorded message ids are reached through the threads of the analysis

- **GIVEN** an analysis with a conversation thread and a child thread, each with a written chat turn
- **AND** a second analysis with a written chat turn
- **WHEN** `purgeAnalysis` completes successfully for the first analysis
- **THEN** no `cortex_message_ids` row remains for either thread of the first analysis, and the rows of the second analysis stay

#### Scenario: Turn records are reached through the threads of the analysis

- **GIVEN** an analysis with a conversation thread and a child thread, each with a closed chat turn
- **WHEN** `purgeAnalysis` completes successfully
- **THEN** no `cortex_thread_turns` row remains for either thread

#### Scenario: The kept tool outputs are removed

- **GIVEN** an analysis with a kept text of a chat turn and a kept text of a run
- **AND** a second analysis with a kept text
- **WHEN** `purgeAnalysis` completes successfully for the first analysis
- **THEN** no `cortex_tool_outputs` row remains for the first analysis, and the row of the second analysis stays

#### Scenario: The workflow footprint is removed

- **GIVEN** an analysis with a completed run whose parent and child step workflows are in the DBOS ledger
- **WHEN** `purgeAnalysis` completes successfully
- **THEN** the status rows of those workflows are gone, and the step-output, stream, input, event, and queue rows that depend on them are gone too

#### Scenario: The report versions are removed

- **GIVEN** an analysis with a report thread that recorded two versions
- **WHEN** `purgeAnalysis` completes successfully
- **THEN** no `cortex_report_versions` row remains for the analysis

#### Scenario: The leases are released

- **GIVEN** an analysis whose run step holds a lease
- **WHEN** `purgeAnalysis` completes successfully
- **THEN** the lease is `released`, and the sandbox reconciler deletes its row when the backend has no machine of the lease

#### Scenario: The workbench states of each person are deleted

- **GIVEN** an analysis with the workbench states of two persons, and a second analysis with a workbench state of one of them
- **WHEN** `purgeAnalysis` completes successfully for the first analysis
- **THEN** no `cortex_workbench_states` row remains for the first analysis, and the row of the second analysis stays

### Requirement: A run that starts during a purge stays reachable

The transaction that deletes the `cortex_*` rows MUST be `READ COMMITTED`, and it MUST lock the row of the analysis before each other data access. That lock MUST exclude the transaction of a launch. Then it MUST read the runs of the analysis again. When it finds a run that the collection of the workflow ids did not find, it MUST fail before it deletes a row, and the purge MUST give an error. A second purge MUST find that run, and it MUST remove its workflow and its rows.

#### Scenario: A launch commits after the purge collected the workflows

- **GIVEN** a purge that collected the workflow ids of an analysis
- **WHEN** a launch commits a run of that analysis before the purge deletes the rows
- **THEN** the purge gives an error, and each `cortex_*` row of the analysis stays

#### Scenario: A launch with a new plan

- **GIVEN** a purge that collected the workflow ids of an analysis
- **WHEN** an ad hoc launch inserts its plan and commits its run before the purge deletes the rows
- **THEN** the purge gives an error, the same as for a plan that existed

#### Scenario: The first launch of an analysis with no row

- **GIVEN** an analysis with a chat, no plan, and no row in `cortex_analysis_state`
- **WHEN** its first launch overlaps the deletes of a purge
- **THEN** the launch waits for the purge, and no workflow of a run stays without the row of its run
- **AND** the run has no subscription of the chat thread that the purge deleted

#### Scenario: The second purge

- **GIVEN** a purge that failed because of a run that started during it
- **WHEN** the host purges the analysis again
- **THEN** the workflow of that run, its row, the thread of its run agent, and its subscription are gone

#### Scenario: A launch waits for the purge

- **GIVEN** a purge that holds the lock of the analysis
- **WHEN** a launch of a plan of the analysis starts
- **THEN** the launch waits, finds no plan after the purge, and fails. It leaves no run, no thread, and no subscription, and it revokes its authorization

### Requirement: A host stops the other work before a purge

The purge finds a run that starts after the collection of the workflow ids, and no other workflow, for example a chat turn. Thus the contract of `purgeAnalysis` MUST tell the host to stop the work of the analysis first. The operation MUST NOT enforce it, because it cannot see the work of a host.

#### Scenario: Other work that starts during a purge

- **GIVEN** a workflow that is no run, and that starts after the purge collected the workflow ids
- **WHEN** the purge ends
- **THEN** the contract does not claim that the purge removed that workflow

### Requirement: The purge removes the records of the pauses

`purgeAnalysis` MUST delete the records of the pauses of the runs of the analysis, in the transaction of the other rows. The records of a different analysis MUST stay. A delete of the row of a run MUST delete its records, thus a purge of an earlier release leaves none.

#### Scenario: The records of the pauses are removed

- **GIVEN** two analyses, each with a record of a pause
- **WHEN** `purgeAnalysis` completes successfully for the first analysis
- **THEN** no record of the first analysis remains, and the record of the second analysis stays

#### Scenario: A purge of an earlier release

- **GIVEN** a run with a record of a pause
- **WHEN** a purge that does not know the records deletes the row of the run
- **THEN** no record of the run remains

### Requirement: A purge leaves no content of a refused fact

`purgeAnalysis` MUST empty the content of each provenance fact of the analysis that is a gap, in the transaction that removes the rows of the analysis. The row MUST keep its name, its number, and its reason. After the purge, a fact of the analysis that becomes a gap MUST keep no content, also when it came after the purge, and also when the refusal and the purge run at the same time. The purge MUST change no content of another analysis. An `ANALYZE` of the server MUST copy no content of a fact into the statistics.

The purge MUST remember the id of the analysis in the same transaction, and no code removes that id. A second purge MUST pass.

#### Scenario: A purge after a refusal

- **GIVEN** an analysis with a fact that the log refused
- **WHEN** the analysis is purged
- **THEN** the row of the fact has its name, its number, and its reason, and no content

#### Scenario: A refusal after the purge

- **GIVEN** a purged analysis with a fact that waits for the log
- **WHEN** the log refuses the fact
- **THEN** the log gets a gap, and the row has no content

#### Scenario: A refusal at the same time

- **GIVEN** a purge and a refusal of one analysis that run at the same time
- **WHEN** the two end, in each order
- **THEN** the row of the fact has no content

#### Scenario: A mark of sent facts at the same time

- **GIVEN** a purge and a mark of the same gaps that run at the same time, on a host with a stricter default isolation level
- **WHEN** the two end, in each order
- **THEN** neither one fails, and each row has no content

#### Scenario: A host that is lost during the purge

- **WHEN** the host of a purge sends no message for 30 s after the last statement of the purge ended, and the purge has its lock
- **THEN** the server ends the session, the purge has no effect, and the caller can run it again

#### Scenario: An analysis with no facts and an id that is no UUID

- **WHEN** such an analysis is purged
- **THEN** the purge completes

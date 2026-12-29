# run-cancellation Specification

## Purpose
The run canceler is the external cancel path of an `executeAnalysis` run. It cancels the parent
workflow and each child workflow. Then it closes what the canceled workflow cannot close: the run
row, the pending step rows, the run charge, and the run mandate. A second cancel changes nothing, and
a cancel never overwrites a completion that occurs at the same time.

## Requirements

### Requirement: The canceler cancels the parent workflow and every child

`createRunCanceler(deps).cancel(runId, session)` SHALL cancel the DBOS parent workflow (whose id equals `runId` by the launch contract) with child-cascading reach, additionally cancel the run's persisted incomplete `child_workflow_id`s, and re-query the step ledger once after the parent cancel to cancel any late-committing child ids. The engine capability SHALL stay internal to the module behind an optional injectable seam whose production default is the `DBOSClient`-backed child-cascading cancel.

#### Scenario: Children reached through both ledgers

- **WHEN** `cancel` runs against an active run with one step row carrying an incomplete `child_workflow_id`
- **THEN** the engine cancel receives the parent workflow id and that child id, with child-cascading enabled

#### Scenario: Late-committing child swept by the re-query

- **WHEN** a child's `child_workflow_id` commits to the step ledger only after the parent cancel was issued
- **THEN** the post-cancel re-query finds it and a second engine cancel covers it

#### Scenario: Engine-cancel failure rejects

- **WHEN** the engine cancel itself fails
- **THEN** `cancel` rejects without converging any ledger, so a host retry finds the run still active

### Requirement: Convergence phases run isolated after the engine cancel

After a successful engine cancel, the canceler MUST converge the ledgers in this order:

1. the read of the run end that the body recorded (see "The canceler repairs the row of a run whose body recorded its end")
2. the end of the run in one transaction: the lock of the run row, the conditional terminal write of the row, the end of its open steps, and the facts of the end for the provenance log (see the `provenance-recorder` capability)
3. the close of the running charge, with `reason: "canceled"`, only when the terminal write changed the row and the body recorded no run end
4. the out-of-band revoke of the mandate, only on the condition of phase 3, and only when the row carries a mandate id.

Each phase MUST have its own guard, so that one failure does not skip the phases after it. A failed read of the recorded run end is the one exception: the canceler then MUST NOT do phase 2.

The writer that wins the run row owns the charge close and the mandate revoke. When the terminal write is refused, the body of the run won the row, and the body closes the charge and revokes its authorization. Thus the canceler MUST NOT close the charge or revoke the mandate. The terminal write fails when a part of its transaction fails, also the end of the open steps and the facts of the end. The canceler MUST NOT close the charge or revoke the mandate then either. The row and the open steps then stay as they are, thus a second cancel converges the run and emits the end of each cut step. No code of the canceler ends a step outside the transaction of phase 2.

The end of the open steps MUST be one statement (see `endOpenSteps` in the `step-execution-tracking` capability). It MUST change the still-`pending` rows of the run to `skipped` and the still-`running` rows to `canceled`. A `running` row that it changes MUST get `completed_at`, a duration from its `started_at`, and the reason `external_cancel`. It MUST NOT change a row that has an end. The canceler MUST count the outcome `canceled` of each `running` step that its own statement ended, and of no other step.

The `converged` flags of the result MUST show what really occurred. `converged.steps` MUST be true when phase 2 ended the open steps, and when the terminal write is refused, because the writer that won the row ended them. It MUST be false when the terminal write fails. `converged.mandate` MUST be true for a row with no persisted mandate id, because no mandate needs a revoke. When the terminal write is refused, `converged.charge` and `converged.mandate` MUST be true, because the canceler has no charge and no mandate to converge. When the terminal write fails, `converged.charge` MUST be false, and `converged.mandate` MUST be false for a row with a persisted mandate id. A failed read of the recorded run end MUST give the same flags as a failed terminal write. When the body recorded a run end, `converged.charge` and `converged.mandate` MUST come from the record, as "The canceler repairs the row of a run whose body recorded its end" states.

#### Scenario: Full convergence

- **WHEN** every phase succeeds for a running run carrying a mandate id
- **THEN** the result is `outcome: "canceled"`, `finalStatus: "canceled"`, and `converged` all true

#### Scenario: A step cut mid-flight settles as canceled

- **GIVEN** an active run with one step row `running` and one step row `pending`
- **WHEN** `cancel` runs and each phase succeeds
- **THEN** the `running` row is `canceled`, with `completed_at` and the reason `external_cancel`
- **AND** the `pending` row is `skipped`, and `converged.steps` is true

#### Scenario: A step that settled first keeps its status

- **WHEN** a child writes its step row `completed` after the engine cancel and before the canceler ends the open steps
- **THEN** the row stays `completed`, and the canceler counts no outcome for the step

#### Scenario: A failed step write keeps the run active

- **GIVEN** a running run with one `running` step, and a database that refuses the end of the open steps one time
- **WHEN** `cancel` runs
- **THEN** the run row and the step row stay `running`, `finalStatus` is `running`, `converged.steps` is false, no charge closes, and `cancel` resolves
- **AND** a second `cancel` ends the run and the step as `canceled`, and it emits one `step_completed` and one `run_completed`

#### Scenario: A failed step write does not skip the other

- **GIVEN** a running run with one `running` and one `pending` step, and a database that refuses the end of the open steps one time
- **WHEN** `cancel` runs two times
- **THEN** the first one changes neither row, and the second one ends the two: `canceled` and `skipped`

#### Scenario: Charge-close failure does not skip the revoke

- **WHEN** `runCharge.close` throws
- **THEN** the mandate is still revoked, `converged.charge` is false, and `cancel` resolves

#### Scenario: No mandate to revoke

- **WHEN** the run row carries no `mandate_id`
- **THEN** no revoke is attempted and `converged.mandate` is true

#### Scenario: A failed terminal write closes no charge

- **GIVEN** a running run that carries a mandate id
- **WHEN** the conditional terminal write fails
- **THEN** the canceler does not close the charge and does not revoke the mandate
- **AND** the open steps stay open, `converged` is all false, and `cancel` resolves

### Requirement: The canceler ends a run whose workflow is dead

A workflow can end and leave its run row `running`: DBOS gives a workflow up after too many recoveries (`MAX_RECOVERY_ATTEMPTS_EXCEEDED`) and runs no code of it, or each attempt of the status write of the body failed. `endDeadRun(runId, session)` MUST read the state of the workflow from the durability engine. When the workflow is active, it MUST change nothing and give `false`. When the workflow ended, it MUST do the convergence of a cancel with the status `failed`, the charge outcome `{ kind: "error" }`, and a reason that says that the workflow ended. It MUST then give `true`. A pause can have suspended the authorization of the dead run. Thus it MUST close the charge, revoke with `RunAuthorizer.revokeByMandateId`, and emit the end under the session of its caller without a run frame, as a cancel does. The close and the revoke MUST come before the terminal write. When the host refuses one of them, the row MUST stay `running`, and the result MUST be `false`. A run of a different analysis than the session MUST NOT change, and the result MUST be `false`. A run end that the body recorded wins, the same as for a cancel.

`endDeadRun` MUST NOT reject. A failure, or a run with no workflow in the engine, MUST go to the log and give `false`, and a later call tries again. No sweep and no boot step calls it: the launch that a dead run blocks calls it (see the `run-launch` capability), and a person can cancel the run at any time.

#### Scenario: DBOS gave up the workflow of a run

- **GIVEN** a `running` run whose workflow has the status `MAX_RECOVERY_ATTEMPTS_EXCEEDED`
- **WHEN** `endDeadRun` runs
- **THEN** the run row is `failed`, the charge is closed and the mandate is revoked under the session of the caller, and the result is `true`

#### Scenario: The workflow still works

- **GIVEN** a `running` run whose workflow is active
- **WHEN** `endDeadRun` runs
- **THEN** no workflow is canceled, the row stays `running`, and the result is `false`

#### Scenario: DBOS gave up a run that waits for a person

- **GIVEN** a `running` run whose pause suspended its authorization, and whose workflow has the status `MAX_RECOVERY_ATTEMPTS_EXCEEDED`
- **WHEN** a person launches the plan of the run again
- **THEN** the run is `failed`, its waiting steps are canceled, its charge is closed, and its authorization is revoked
- **AND** the launch starts a new run

#### Scenario: The host refuses the session of the launch

- **GIVEN** a dead run, and a launch whose session the host refuses
- **WHEN** the launch ends the dead run
- **THEN** the row stays `running`, the launch starts nothing, and its result names the dead run
- **AND** a later launch with a session that the host accepts ends the dead run and starts its own run

#### Scenario: The run belongs to a different analysis

- **GIVEN** a dead run of an analysis
- **WHEN** `endDeadRun` runs with a session of a different analysis
- **THEN** no workflow is canceled, the row stays `running`, and the result is `false`

### Requirement: Cancel is idempotent and never clobbers a concurrent completion

A cancel of an already-terminal run SHALL short-circuit to `outcome: "already_terminal"` with the row's status and no engine call. A cancel of a run with a paused step SHALL delete the rows of the pauses of the run (see the work-pause spec). When the run completes concurrently between the active-check and the terminal write, the conditional write SHALL refuse the transition and `finalStatus` SHALL report the run's own terminal status. The body of the run then owns the charge close and the mandate revoke, thus the canceler MUST NOT do them.

#### Scenario: Second cancel short-circuits

- **WHEN** `cancel` runs against a run whose status is `completed`, `partial`, `failed`, or `canceled`
- **THEN** it returns `outcome: "already_terminal"` with that status, converged flags false, and issues no engine cancel and no charge close

#### Scenario: Concurrent completion wins the row

- **WHEN** the run transitions to `completed` between the canceler's read and its terminal write
- **THEN** the write reports no transition, `finalStatus` is `completed`, and the pending-step sweep still runs (it touches only still-`pending` rows)
- **AND** the canceler does not close the charge and does not revoke the mandate
- **AND** `converged.charge` and `converged.mandate` are true

#### Scenario: Unknown run

- **WHEN** `cancel` is called with a `runId` no row exists for
- **THEN** it rejects with `UnknownRunError`

### Requirement: The canceler records the end of the run that it cancels

The canceler MUST take the optional `ProvenanceSeam` of the harness. That value can bind a run emit. If the conditional terminal write changes the run row to `canceled`, the canceler MUST emit these events through that run emit, in this order:

1. One `step_completed` event with the status `canceled` for each step that the cancel cut. A cut step is a step row with a child workflow id and no `completed_at`, read after the engine cancel.
2. One `run_completed` event with the status `canceled`.

Each event MUST carry the session that the caller gave to `cancel`. The canceler MUST read the wall clock one time, after the terminal write, and each event MUST carry that time as `atMs`. The canceler is not a workflow, thus no replay fires these events again. The conditional write lets only one cancel of a run win, thus only one cancel emits them.

The `durationMs` of `run_completed` MUST be `atMs` minus the `started_at` of the run row, and not less than 0. The `durationMs` of each `step_completed` MUST be `atMs` minus the `started_at` of its step row, and not less than 0. It MUST be absent when the step row has no valid `started_at`.

When the read of the cut steps fails, the canceler MUST emit no `step_completed` event, and it MUST still emit `run_completed`.

A cancel whose terminal write changes no row MUST emit nothing, because the run ended by itself and its body recorded the end. A cancel that finds a run end that the body recorded MUST emit nothing, also when its repair write changes the row to `canceled`. A failed read of the recorded run end MUST emit nothing. A failed terminal write MUST emit nothing. A cancel of an already-terminal run MUST emit nothing. A throw of the run emit MUST go to the log. It MUST NOT skip a later event or a later convergence phase. It MUST NOT change the result of `cancel`. When no run emit is bound, the canceler MUST behave as it did with no `ProvenanceSeam`.

#### Scenario: A won cancel records the cut steps and the run end

- **GIVEN** an active run with one cut step, and a bound run emit
- **WHEN** `cancel` runs and the terminal write changes the run row to `canceled`
- **THEN** the run emit receives `step_completed` with the status `canceled` for the cut step, and then `run_completed` with the status `canceled`
- **AND** each event carries the session of the cancel and the same `atMs`
- **AND** the `durationMs` of each event is `atMs` minus the `started_at` of its row

#### Scenario: A concurrent completion emits nothing

- **WHEN** the run changes to `completed` between the read of the canceler and its terminal write
- **THEN** the run emit receives no event

#### Scenario: A recorded run end emits nothing

- **GIVEN** a running run whose body recorded its run end with the status `canceled`
- **WHEN** `cancel` runs and its repair write changes the row to `canceled`
- **THEN** the run emit receives no event

#### Scenario: A second cancel emits nothing

- **WHEN** `cancel` runs against a run whose status is `canceled`
- **THEN** the run emit receives no event

#### Scenario: A failed read of the cut steps still records the run end

- **WHEN** the read of the cut steps after the engine cancel fails, and the terminal write wins
- **THEN** the run emit receives `run_completed` with the status `canceled`, and no `step_completed` event

#### Scenario: A throwing run emit does not stop the convergence

- **WHEN** the bound run emit throws on each event
- **THEN** the canceler emits each event, logs each throw, settles the step rows, closes the charge, and revokes the mandate
- **AND** `cancel` resolves with the same result that it gives with no `ProvenanceSeam`

#### Scenario: No bound run emit changes nothing

- **WHEN** the canceler has no `ProvenanceSeam`, or one with no run emit
- **THEN** `cancel` converges the ledgers and gives the same result as before, and it emits nothing

### Requirement: The canceler repairs the row of a run whose body recorded its end

After a failed status write, the body of the run does the run end, and it records the run end in the durability engine (see the `workflow-failure-lifecycle` capability). The row of the run then stays `running`. After the engine cancel and before its terminal write, the canceler MUST read that record. The read has three results:

- When the record is present, the body owns the run end. The terminal write MUST write the status and the error of the record, and only to a `running` row. The canceler MUST NOT emit an event, close the charge, or revoke the mandate. When the write changes the row, the canceler MUST record the run outcome metric with the status of the record. It MUST end the open steps of the run, count them, and keep the facts of the end, as "Convergence phases run isolated after the engine cancel" states. The body kept no end in the provenance log, because it did not end the row. `converged.charge` MUST be the result of the charge close in the record, and `converged.mandate` MUST be the result of the revoke in the record. These flags apply when the write changes the row, when it changes nothing, and when it fails. `finalStatus` MUST be the status of the row after the write.
- When the record is absent, the canceler MUST do the terminal write of `canceled`, as "Convergence phases run isolated after the engine cancel" states.
- When the read fails, the canceler MUST NOT do a terminal write. It MUST NOT emit an event, close the charge, or revoke the mandate. The open steps stay open, and `cancel` resolves. The row stays `running`, thus a second cancel converges the run. A record whose value does not have the shape of a recorded run end counts as a failed read.

In each of the three results, `outcome` MUST be `canceled`.

#### Scenario: A recorded run end repairs the row

- **GIVEN** a running run that carries a mandate id, and whose body recorded its run end with the status `completed`, no error, a successful charge close, and a successful revoke
- **WHEN** `cancel` runs
- **THEN** the run row holds `completed`, with `completed_at` set and no error
- **AND** the canceler emits no event, closes no charge, and revokes no mandate
- **AND** the result is `outcome: "canceled"`, `finalStatus: "completed"`, and `converged.charge` and `converged.mandate` true

#### Scenario: A recorded run end keeps the error of the body

- **GIVEN** a running run whose body recorded its run end with the status `failed` and an error
- **WHEN** `cancel` runs
- **THEN** the run row holds `failed` with that error

#### Scenario: The flags show a failed charge close of the body

- **GIVEN** a running run whose body recorded its run end with a failed charge close and a successful revoke
- **WHEN** `cancel` runs and the repair write changes the row
- **THEN** `converged.charge` is false and `converged.mandate` is true

#### Scenario: The repair keeps the end for the provenance log

- **GIVEN** a running run whose body recorded its run end with the status `completed`
- **WHEN** `cancel` runs on a host with a log
- **THEN** the log has the start of the run, the end of each started step, and one end `completed` of the run from outside

#### Scenario: A repair write that changes nothing records no metric

- **GIVEN** a running run whose body recorded its run end with the status `completed`
- **WHEN** the row leaves `running` after the read of the canceler and before its repair write
- **THEN** the repair write changes nothing, the canceler records no run outcome metric, and `finalStatus` is the status of the row

#### Scenario: A record with a wrong shape counts as a failed read

- **GIVEN** a running run that carries a mandate id, and a recorded value with no `status`
- **WHEN** `cancel` runs
- **THEN** the run row stays `running`, the canceler emits no event, closes no charge, and revokes no mandate
- **AND** `converged.charge` and `converged.mandate` are false

#### Scenario: A failed read of the recorded run end writes nothing

- **GIVEN** a running run that carries a mandate id
- **WHEN** the read of the recorded run end fails
- **THEN** the run row stays `running`
- **AND** the canceler emits no event, closes no charge, and revokes no mandate
- **AND** the open steps stay open, `converged` is all false, and `cancel` resolves

### Requirement: One workflow ends the work of a run that a retry ended

A retry of a paused run ends the row of the run and its open steps in its own transaction, and it keeps the facts of that end (see the `provenance-recorder` capability). The same transaction MUST enqueue one workflow, `endRetriedRun`, with the id `end:{runId}` of the ended run. No other place MUST start it. One id gives one execution.

The workflow MUST do the other acts of the convergence of a cancel, as if its own terminal write changed the row: the engine cancel with the children, the end of the run agent, the end of the leases, the delete of the pauses, the abort of the asks, the `run.failed` item, the events of the end, the close of the charge, and the revoke. It MUST change no row of a step, and it MUST keep no fact. The steps that the transaction of the retry canceled are the steps that it cut: it MUST emit their ends and count their outcomes. The pause suspended the authorization of the ended run. Thus the workflow MUST act under the session of the retry that enqueued it, without the run frame of that session. Its input holds the id of that retry, and the input of the workflow of the retry holds the session. It MUST revoke with `RunAuthorizer.revokeByMandateId`, as a cancel does.

A cancel of the retry revokes the authorization of the retry. When the workflow `end:{runId}` exists, the cancel of the retry MUST first cancel the workflows of the earlier run, end its leases, close its charge, and revoke its authorization, under the session of the cancel. The status of `end:{runId}` does not matter, because it can be complete with an act refused. The `converged.charge` and `converged.mandate` of the cancel MUST be false when the host refuses one of these acts. Thus a host can get each of these two acts again, and it MUST accept them.

The workflow MUST NOT be a child of the retry, thus a cancel of the retry does not cancel it. It MUST NOT wait in the queue of the runs, because a paused run holds its place there until its end. After a crash in the middle of its acts, the recovery MUST do them again, as the recovery of the body of a run does.

#### Scenario: The end of a paused run after its retry

- **GIVEN** a run that a retry ended, with one completed step, one paused step, and one pending step
- **WHEN** the workflow `end:{runId}` runs
- **THEN** the workflows of the run are canceled, no row of a pause of the run is left, the completed step stays, the paused step is `canceled`, and the pending step is `skipped`
- **AND** the run emits one `step_completed` for the paused step and one `run_completed`
- **AND** the charge is closed and the authorization is revoked under the session of the retry

#### Scenario: A person stops the new run before its first step

- **GIVEN** a retry of a paused run that committed, and whose body did not start
- **WHEN** a person cancels the new run
- **THEN** the workflows of the earlier run are canceled, its charge is closed, and its authorization is revoked

#### Scenario: A person stops the new run during the end of the earlier one

- **GIVEN** a retry of a paused run, and the workflow `end:{runId}` that runs
- **WHEN** a person cancels the new run
- **THEN** the charge of the earlier run is closed and its authorization is revoked under the session of the cancel

#### Scenario: A crash in the middle of the end of a run whose retry is stopped

- **GIVEN** a workflow `end:{runId}` whose process died after the engine cancel, and a retry that a person canceled
- **WHEN** a host starts again
- **THEN** the charge of the earlier run is closed, and its authorization is revoked

#### Scenario: The retry of a run that ended by itself

- **GIVEN** a `failed` run, or a run that a person stopped, whose workflow still does its last work
- **WHEN** a person retries the run, and then cancels the retry
- **THEN** no workflow `end:{runId}` exists, and the workflow, the row, the charge, and the authorization of the earlier run stay as they are

#### Scenario: The host refused an act to the end of the earlier run

- **GIVEN** a workflow `end:{runId}` that is complete, and a host that refused the close of the charge to it
- **WHEN** a person cancels the retry
- **THEN** the charge of the earlier run is closed under the session of the cancel

#### Scenario: The host refuses an act of the earlier run to the cancel of the retry

- **WHEN** a person cancels the retry, and the host refuses the close of the charge of the earlier run
- **THEN** `converged.charge` is false

#### Scenario: The end of a retried run fails one time

- **GIVEN** a paused run that a retry ended, and an engine that refuses the cancel one time
- **WHEN** the step of the workflow `end:{runId}` runs two times
- **THEN** the first try emits nothing, counts nothing, and does no act at the host
- **AND** the second one does each act one time, and the rows and the log stay as the retry left them

### Requirement: Each end from outside wakes the chats that follow the run

A stop, the end of a dead run, and the end of a paused run that a retry continues MUST wake each thread whose `run.failed` item has the wake flag. The wake turn MUST be no child of the work that ended the run. The workflow that ends a retried run MUST wake the threads after its step, because DBOS refuses the start of a workflow in a step.

#### Scenario: Another person retries a paused run

- **GIVEN** a paused run of `u1`, and a free chat that follows it
- **WHEN** `u2` retries the run
- **THEN** a wake turn of the chat starts

#### Scenario: A person stops a run

- **GIVEN** a paused run, and a free chat that follows it
- **WHEN** a person stops the run
- **THEN** a wake turn of the chat starts

#### Scenario: A step ends a dead run

- **GIVEN** a run whose workflow is dead, and a free chat that follows it
- **WHEN** a launch in a step of another workflow ends the run
- **THEN** a wake turn of the chat starts, and it is no child of that workflow

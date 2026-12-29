## MODIFIED Requirements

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

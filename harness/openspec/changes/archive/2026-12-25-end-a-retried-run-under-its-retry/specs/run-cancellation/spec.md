## MODIFIED Requirements

### Requirement: One workflow ends the work of a run that a retry ended

A retry of a paused run sets the row of the run to `canceled` in its own transaction. The same transaction MUST enqueue one workflow, `endRetriedRun`, with the id `end:{runId}` of the ended run. No other place MUST start it. One id gives one execution.

The workflow MUST do the convergence of a cancel, as if its own terminal write changed the row: the engine cancel with the children, the end of the run agent, the end of the leases, the delete of the pauses, the abort of the asks, the settle of the step rows, the `run.failed` item, the events of the end, the close of the charge, and the revoke. The pause suspended the authorization of the ended run. Thus the workflow MUST act under the session of the retry that enqueued it, without the run frame of that session. Its input holds the id of that retry, and the input of the workflow of the retry holds the session. It MUST revoke with `RunAuthorizer.revokeByMandateId`, as a cancel does.

A cancel of the retry revokes the authorization of the retry. When the workflow `end:{runId}` exists, the cancel of the retry MUST first cancel the workflows of the earlier run, end its leases, close its charge, and revoke its authorization, under the session of the cancel. The status of `end:{runId}` does not matter, because it can be complete with an act refused. The `converged.charge` and `converged.mandate` of the cancel MUST be false when the host refuses one of these acts. Thus a host can get each of these two acts again, and it MUST accept them.

The workflow MUST NOT be a child of the retry, thus a cancel of the retry does not cancel it. It MUST NOT wait in the queue of the runs, because a paused run holds its place there until its end. After a crash in the middle of its acts, the recovery MUST do them again, as the recovery of the body of a run does.

#### Scenario: The end of a paused run after its retry

- **GIVEN** a run that a retry ended, with one completed step, one paused step, and one pending step
- **WHEN** the workflow `end:{runId}` runs
- **THEN** the workflows of the run are canceled, no row of a pause of the run is left, the completed step stays, the paused step is `canceled`, and the pending step is `skipped`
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

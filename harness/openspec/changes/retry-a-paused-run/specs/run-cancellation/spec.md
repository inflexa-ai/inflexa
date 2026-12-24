## ADDED Requirements

### Requirement: The canceler ends the work of a run that a retry ended

A retry of a paused run sets the row of the run to `canceled` in its own transaction. `endRetriedRun(runId)` MUST then do the convergence of a cancel, as if its own terminal write changed the row: the engine cancel with the children, the end of the run agent, the end of the leases, the delete of the pauses, the abort of the asks, the settle of the step rows, the `run.failed` item, the events of the end, the close of the charge, and the revoke. The person of the retry can be a different person than the owner of the run. Thus it MUST act under the `RunSession` of the ended run, which the input of its workflow holds, and revoke with `RunAuthorizer.revoke`. A second call MUST do no harm.

#### Scenario: The end of a paused run after its retry

- **GIVEN** a run that a retry ended, with one completed step, one paused step, and one pending step
- **WHEN** `endRetriedRun` runs
- **THEN** the workflows of the run are canceled, no row of a pause of the run is left, the completed step stays, the paused step is `canceled`, and the pending step is `skipped`
- **AND** the charge is closed and the authorization is revoked under the session of the ended run

### Requirement: A cancel of a retry also ends the paused run before it

A canceled workflow that did not start runs no step. Thus a cancel of a run MUST also do `endRetriedRun` for its source run, when the row of the source run is terminal and its workflow is still active.

#### Scenario: A person stops the new run at once

- **GIVEN** a retry of a paused run that committed, and whose workflow did not start
- **WHEN** a person cancels the new run
- **THEN** the workflows of the earlier run are canceled, and its authorization is revoked

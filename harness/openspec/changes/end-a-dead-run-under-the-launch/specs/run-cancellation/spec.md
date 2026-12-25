## MODIFIED Requirements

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

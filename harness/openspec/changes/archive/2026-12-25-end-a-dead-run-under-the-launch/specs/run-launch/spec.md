## MODIFIED Requirements

### Requirement: A dead run does not hold its plan

When a launch finds an active run of its plan, it MUST make sure that the workflow of that run is active. When the workflow ended, the launch MUST end that run under its own session (see the `run-cancellation` capability), and then it MUST start its own run. When that end fails, the launch MUST give the active run with `started: false`.

#### Scenario: DBOS gave up the active run of a plan

- **GIVEN** a plan whose active run has the workflow status `MAX_RECOVERY_ATTEMPTS_EXCEEDED`
- **WHEN** a person launches the plan
- **THEN** the dead run is `failed`, and the result names a new run with `started: true`

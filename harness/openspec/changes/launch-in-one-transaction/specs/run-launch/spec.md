## ADDED Requirements

### Requirement: A run and its workflow start in one transaction

The launch of a run MUST insert the run row, the row of its run agent, and the subscription of its thread, and MUST enqueue the `executeAnalysis` workflow under the run id, in one database transaction. No observer MUST see one of them without the others. No repair at the boot and no retry MUST be necessary for a run whose workflow did not start.

#### Scenario: A failure before the commit

- **GIVEN** a launch that fails after the insert of the row and before the commit
- **THEN** no run row and no workflow exist, the authorization of the launch is revoked, and the plan is free

#### Scenario: A host dies directly after the commit

- **GIVEN** a host that gets SIGKILL directly after the commit of a launch
- **WHEN** a host starts again
- **THEN** the run works to its end under the same run id, and its provenance equals the provenance of a run with no crash

#### Scenario: A launch from a step of a workflow

- **WHEN** a tool call of a chat turn launches a run
- **THEN** the workflow of the run has no parent, and a cancel of the turn with its children does not reach the run

### Requirement: One plan has one active run

The unique index on the active run of a plan MUST decide between concurrent launches. A launch that loses MUST give the active run, and it MUST revoke its own authorization.

#### Scenario: Concurrent launches of one plan

- **WHEN** 8 callers launch the same plan at the same time
- **THEN** one run row and one workflow exist, one result has `started: true`, and each other result names that run with `started: false`
- **AND** each authorization but the one of the run is revoked

### Requirement: A launch is idempotent by its run id

A caller can give the run id of a launch: a tool call derives it from the call, and a retry uses its attempt id. When a run with that id exists, the launch MUST give it, and it MUST authorize and write nothing. The analysis, the plan, and the person of that run MUST match the launch. Otherwise the launch MUST be refused, with no information about the run.

#### Scenario: A tool call runs again

- **GIVEN** a tool call that launched a run, and whose step did not record its result
- **WHEN** the step runs again
- **THEN** it gives the same run, and one run row, one workflow, and one authorization that stays exist

#### Scenario: A run id of a different analysis

- **GIVEN** a run of a different analysis under the given run id
- **WHEN** a caller launches with that id
- **THEN** the launch is refused, and the refusal does not describe the run

### Requirement: The pool of the harness is on the system database of DBOS

The pool that a host gives to the harness MUST connect to the database that DBOS uses as its system database. `bootHarness` MUST compare the two before it registers a workflow. When they differ, the boot MUST fail with an error that names the two databases and the rule. The error MUST hold no password.

#### Scenario: A pool on a different database

- **GIVEN** a host whose pool and whose DBOS configuration name two databases
- **WHEN** the harness boots
- **THEN** the boot fails before DBOS launches, and the error names the two databases

### Requirement: A launched run starts soon

The queue of the runs MUST poll at an interval that keeps the delay from the commit of a launch to the start of its body below 1 s on an idle host.

#### Scenario: An approval starts its run

- **WHEN** a person approves a plan on an idle host
- **THEN** the body of the run starts in less than 1 s after the commit

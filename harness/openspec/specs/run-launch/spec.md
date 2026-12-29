# run-launch Specification

## Purpose
Start a run and its workflow in one database transaction, one time for each request and one at a time for each plan, with no repair of a run that has no workflow.

## Requirements

### Requirement: A run and its workflow start in one transaction

The launch of a run MUST insert the run row, the row of its run agent, and the subscription of its thread, and MUST enqueue the `executeAnalysis` workflow under the run id, in one database transaction. No observer MUST see one of them without the others. No repair at the boot and no retry MUST be necessary for a run whose workflow did not start.

#### Scenario: A failure before the commit

- **GIVEN** a launch that fails after the insert of the row and before the commit
- **THEN** no run row and no workflow exist, the authorization of the launch is revoked, and the plan is free

#### Scenario: A host dies before the commit

- **GIVEN** a host that gets SIGKILL in the transaction of a launch, after the insert of the row
- **THEN** no run row and no workflow exist, and the plan is free
- **AND** a second launch with the same run id starts one run

#### Scenario: A host dies directly after the commit

- **GIVEN** a host that gets SIGKILL directly after the commit of a launch
- **WHEN** a host starts again
- **THEN** the run works to its end under the same run id, and its provenance equals the provenance of a run with no crash

#### Scenario: A launch from a step of a workflow

- **WHEN** a tool call of a chat turn launches a run
- **THEN** the workflow of the run has no parent, and a cancel of the turn with its children does not reach the run

### Requirement: One plan has one active run

The transaction of a launch MUST first lock the row of the analysis, thus a purge of the analysis does not run beside it. Then it MUST lock the row of the plan before it reads the newest run, thus the launches of one plan are serial. The unique index on the active run of a plan MUST refuse a second active run. A launch that loses MUST give the active run, and it MUST revoke its own authorization. A launch that gives an active run MUST subscribe its thread under the lock of the analysis. A subscription MUST need the row of the run and the row of the thread, both of the same analysis. A launch that finds no plan after its locks MUST give `plan_not_found`. Each lock wait of a launch, and of the write of its plan, MUST end after 10 s with an error.

#### Scenario: Concurrent launches of one plan

- **WHEN** 8 callers launch the same plan at the same time
- **THEN** one run row and one workflow exist, one result has `started: true`, and each other result names that run with `started: false`
- **AND** each authorization but the one of the run is revoked

#### Scenario: A rival run starts and ends during a launch

- **GIVEN** a launch whose caller saw no run of the plan
- **WHEN** a different run of the plan starts and ends before the transaction of the launch commits
- **THEN** the launch starts nothing, and its result names that run with `started: false`

### Requirement: A dead run does not hold its plan

When a launch finds an active run of its plan, it MUST make sure that the workflow of that run is active. When the workflow ended, the launch MUST end that run under its own session (see the `run-cancellation` capability), and then it MUST start its own run. When that end fails, the launch MUST give the active run with `started: false`.

#### Scenario: DBOS gave up the active run of a plan

- **GIVEN** a plan whose active run has the workflow status `MAX_RECOVERY_ATTEMPTS_EXCEEDED`
- **WHEN** a person launches the plan
- **THEN** the dead run is `failed`, and the result names a new run with `started: true`

### Requirement: A lost answer of a commit does not stop a run

When the commit of a launch gives no answer, the launch MUST wait for the end of that transaction before it reads the run. It MUST revoke its authorization only when the run does not hold it. Each other failure of the transaction leaves no run, and the launch MUST revoke its authorization then.

#### Scenario: A commit lands after its answer is lost

- **GIVEN** a launch whose connection fails during the commit
- **WHEN** the server completes the commit later
- **THEN** the result names the run with `started: true`, and its authorization stays

### Requirement: A launch is idempotent by its run id

A caller can give the run id of a launch: a tool call derives it from the call, and a retry uses its attempt id. When a run with that id exists, the launch MUST give it, and it MUST authorize and write nothing. The analysis, the plan, the person, the source run, and the thread of that run MUST match the launch. An existing workflow under the id with no run MUST refuse the launch. Otherwise the launch MUST give `run_not_found` with the given id, and a retry MUST give `retry_attempt_conflict`.

#### Scenario: A tool call runs again

- **GIVEN** a tool call that launched a run, and whose step did not record its result
- **WHEN** the step runs again
- **THEN** it gives the same run, and one run row, one workflow, and one authorization that stays exist

#### Scenario: A run id of a different analysis

- **GIVEN** a run of a different analysis under the given run id
- **WHEN** a caller launches with that id
- **THEN** the result is the refusal `run_not_found` with that id, and nothing starts

### Requirement: The pool of the harness is on the system database of DBOS

The pool that a host gives to the harness MUST connect to the database that DBOS uses as its system database. `bootHarness` MUST compare the two before it applies a migration. When they differ, the boot MUST fail with an error that names the two databases and the rule. When the system database does not answer, or when it cuts the connection of the check, the boot MUST fail with an error that names the database. The process of the host MUST go on. Each error MUST hold no password.

#### Scenario: A pool on a different database

- **GIVEN** a host whose pool and whose DBOS configuration name two databases
- **WHEN** the harness boots
- **THEN** the boot fails before DBOS launches, and the error names the two databases

#### Scenario: The system database cuts the connection of the check

- **WHEN** the server of the system database cuts the connection while the boot compares the two databases
- **THEN** the boot fails with an error that names the database, and the process goes on

### Requirement: A launched run starts soon

The queue of the runs MUST poll at an interval that keeps the delay from the commit of a launch to the start of its body below 1 s on an idle host.

#### Scenario: An approval starts its run

- **WHEN** a person approves a plan on an idle host
- **THEN** the body of the run starts in less than 1 s after the commit

### Requirement: The runtime binds the launch of a stored plan

`CoreRuntime` MUST give `launchPlanRun`, bound over the deps of the approval of a plan and of the `execute_analysis` tool. A host that replays a plan with no chat turn and no person on a thread MUST use it. Such a run MUST emit no approval event.

#### Scenario: A replay of a plan file

- **GIVEN** a stored plan, and a session with no thread
- **WHEN** a host calls `launchPlanRun`
- **THEN** the run starts with its run agent, and its provenance holds no `approve-plan` event

### Requirement: The run launcher starts work only in a transaction

`RunLauncher` SHALL have one method, `launchWith`, which commits the rows of its caller and the enqueue of the workflow in one transaction. When the caller gives no input for the workflow, the rows SHALL commit and no workflow SHALL start, and the result SHALL say it. A start SHALL be able to name a queue with its limit, and a priority in that queue. The launcher SHALL write the limit that the caller gives. With no queue, the workflow SHALL go into the queue of the runs. A start SHALL be able to name the run whose row its caller ended. The launcher SHALL then enqueue the workflow that ends the work of that run in the same transaction (see the `run-cancellation` capability).

#### Scenario: Rows with no start

- **WHEN** a caller of `launchWith` writes a row and gives no input
- **THEN** the row is committed, no workflow exists under the id, and the result says that nothing started

#### Scenario: A queue with a limit and a priority

- **GIVEN** a queue with the limit 2, two workflows of it that run, and two that wait with the priorities 5 and 1
- **WHEN** one of the workflows ends
- **THEN** the workflow with the priority 1 starts, and the other one waits

#### Scenario: A host with a new limit

- **GIVEN** a queue that an earlier host registered with the limit 1
- **WHEN** a host starts work in that queue with the limit 3
- **THEN** the limit of the queue is 3

#### Scenario: A start that ends a run

- **GIVEN** a caller of `launchWith` that names an ended run
- **WHEN** the transaction commits
- **THEN** the workflow of the start and the workflow `end:{runId}` of the ended run exist
- **AND** when the caller refuses its rows, neither of them exists

## MODIFIED Requirements

### Requirement: Launching an analysis run is a deliberate action

The system MUST give a dedicated command that launches a full `executeAnalysis` run for a resolved analysis from a validated plan.

The command runs with no local server. It resolves the analysis from the local database, and it boots a runtime in its own process. Only one runtime runs on a machine at one time. Thus the command MUST refuse while the local server, or a different process, holds the runtime or the lock of the analysis. The refusal names the process, and it comes before any persistence or launch.

The command MUST do these steps in this order:

1. Resolve the analysis reference.
2. Do the pre-flight prerequisite gates. These are the same actionable gates as the profile launch: the sandbox image, the embedding endpoint, the skills directory, the proxy key, the model, and Postgres. The analysis workspace root must also resolve to a writable location.
3. Validate the plan file. These are the pure parse, schema, and `validatePlan` gates, and they persist nothing.
4. Claim the lock of the analysis, then boot the embedded runtime.
5. Stage nothing. The run reads the staged sources of the project of the analysis as they are (`project-sources`). The run engine never downloads.
6. Seed the harness analysis ledger row.
7. Persist the validated plan under its deterministic id.
8. Trigger the run.

The plan validation MUST come before the boot, per the plan-intake spec. Thus a malformed or invalid plan is refused before any side effect: no boot, no staging, and no ledger row. Only the deterministic-id persistence needs the booted pool.

A passive flow MUST NOT trigger a run. A bare `inflexa` launch and the TUI startup are passive flows. A run starts only from this command, or from the `execute_analysis` tool inside a chat turn in the local server.

An unresolvable or non-writable workspace root MUST stop the command before the boot, and give an actionable message. There is no fallback location.

#### Scenario: Full launch sequence on a prepared analysis

- **WHEN** the command runs for an analysis whose project has a staged source, a valid plan file, and satisfied prerequisites
- **THEN** the plan is persisted, and no file is staged
- **AND** an `executeAnalysis` workflow is launched, whose run row exists in the harness ledger

#### Scenario: A project with no staged source refuses the launch

- **GIVEN** an analysis whose project has a source that no pass staged
- **WHEN** the command runs with a plan file
- **THEN** it exits non-zero before the boot with a message that names `inflexa source add` and the refresh, and it stages nothing

#### Scenario: Failed prerequisite is reported before side effects

- **WHEN** a prerequisite fails pre-flight, for example an absent sandbox image or an unreachable embeddings endpoint
- **THEN** the command exits with that prerequisite's actionable message, and it produced no staging, no plan persistence, and no run row

#### Scenario: Invalid plan is rejected before boot

- **WHEN** the plan file is unreadable, is not valid JSON, fails the plan schema, or fails `validatePlan` (a cycle, an unknown agent, absent resources, or zero steps)
- **THEN** the command exits with the plan's actionable error before the runtime boots
- **AND** the runtime never starts, nothing is staged, and no ledger row or plan row is written

#### Scenario: Non-writable workspace blocks the launch before side effects

- **WHEN** the analysis's workspace root cannot resolve or is not writable
- **THEN** the command exits with the workspace's actionable message before the boot or any ledger write

#### Scenario: Missing completed data profile warns but does not block

- **WHEN** a source of the project of the analysis has no completed profile in the harness ledger
- **THEN** the command gives a warning, because agents orient on the profile summary, and it continues with the launch

#### Scenario: A running local server refuses the launch

- **GIVEN** the local server runs and holds the runtime
- **WHEN** the command runs
- **THEN** it exits with a message that names the process that holds the analysis or the runtime
- **AND** it staged nothing, persisted no plan, and launched no workflow

### Requirement: Kill/resume durability is verified end-to-end

The change MUST prove DBOS crash recovery against the embedded runtime, with a live run. The proof is to kill the cli mid-workflow, to boot again, and then to confirm two things: the workflow resumes to a terminal state, and the status views report it.

The proof MUST cover both durable workflow types: the analysis-run path (`executeAnalysis`) and the data-profile path (`runDataProfile`).

One recovery path reclaims both. There is one runtime and the executor is `local`, and the launch resolves each in-flight workflow by its registered name. Thus the next boot adopts a killed workflow of either type, `recovery_attempts` increments, and the workflow runs to a terminal state under its original id. The status views then report the outcome.

#### Scenario: Killed run resumes on next boot

- **WHEN** the cli is killed while a run workflow is in flight and the cli later boots the runtime again
- **THEN** DBOS recovery resumes the run under the same run id, it reaches a terminal state, and the status view shows the outcome

#### Scenario: Killed data profile resumes on next boot

- **WHEN** the cli is killed while a data-profile workflow is in flight and the cli later boots the runtime again
- **THEN** DBOS recovery resumes the profile under the same workflow id, it reaches a terminal state, and `inflexa source ls` shows the outcome

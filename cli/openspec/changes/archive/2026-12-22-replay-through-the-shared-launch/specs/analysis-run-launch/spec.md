## RENAMED Requirements

- FROM: `### Requirement: Trigger semantics match the harness's own plan-execution flow`
- TO: `### Requirement: The command launches through the shared launch of the harness`

## MODIFIED Requirements

### Requirement: The command launches through the shared launch of the harness

The command MUST start the run through `launchPlanRun` of the runtime. This is the launch that the `execute_analysis` tool and the approval of a plan use. The command MUST NOT write the row of a run, authorize a run, or start a workflow itself.

The session of the launch is the local person, with no thread. The label of its provenance names the command.

The launch links the packages of the plan before it authorizes. The command MUST show each refusal of the launch as an actionable text. A refusal of a package names the package and the remedy command. A launch that starts nothing MUST leave no row of a run, thus the person can run the command again.

#### Scenario: Active run dedups instead of double-launching

- **WHEN** a launch is requested while a run for the same analysis and plan id is active
- **THEN** the command names the active run and waits for it, and it does not start a second workflow

#### Scenario: Launch failure releases the dedup slot

- **WHEN** the start of the workflow fails
- **THEN** no row of the run exists, and a subsequent invocation can launch fresh

#### Scenario: A plan names a package that the pool does not hold

- **WHEN** a step of the plan names a package that the pool does not hold
- **THEN** the command exits non-zero with the package and its `inflexa store add` remedy, and no run exists

#### Scenario: A plan names an agent that is not available

- **WHEN** a step of the plan names an agent that the catalog does not hold
- **THEN** the command exits non-zero with the step and the agent, and no run exists

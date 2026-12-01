# Spec Delta

## REMOVED Requirements

### Requirement: Empty, unavailable, and truncated activity are explicit

**Reason**: The `[Run Activity]` record is removed. The roster record lists the run agents (see the run-agent capability).

**Migration**: The roster record.

### Requirement: A turn stores the fresh run activity of the running runs after the user message

**Reason**: The `[Run Activity]` record is removed. The roster record lists the run agents, and a turn stores it only when its text changes.

**Migration**: The roster record.

## MODIFIED Requirements

### Requirement: Launch and prompt contracts prevent inspect polling loops

`execute_analysis` MUST return the launched or deduplicated run's `runId`, the handle of its run agent, and `status: "in_progress"`. A turn that must have the end of a run calls `wait`. The end of the run arrives as the report of the run agent. A question about a running run goes to the run agent with `send_to_agent`.

#### Scenario: Newly launched run is explicitly in progress

- **WHEN** `execute_analysis` starts a new workflow
- **THEN** its model-visible result contains the run id, the handle of the run agent, and `status: "in_progress"`

#### Scenario: Deduplicated active launch is explicitly in progress

- **GIVEN** the requested plan or ad hoc invocation already has a non-terminal run
- **WHEN** `execute_analysis` returns the existing run
- **THEN** its model-visible result contains the existing run id, the handle of its run agent, and `status: "in_progress"`

#### Scenario: Wait cutoff ends inspection for the turn

- **GIVEN** a run that is in progress
- **WHEN** the turn must have the end of the run
- **THEN** the agent calls `wait`, and no tool polls the ledger of the run

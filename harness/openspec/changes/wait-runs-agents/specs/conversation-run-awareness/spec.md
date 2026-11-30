# Spec Delta

## MODIFIED Requirements

### Requirement: Launch and prompt contracts prevent inspect polling loops

`execute_analysis` MUST return the launched or deduplicated run's `runId` with `status: "in_progress"`. `inspect_run` MUST NOT wait for a run. A turn that must have the end of a run calls `wait`, and the end of the run arrives as an item of the inbox (see the run-events capability).

#### Scenario: Newly launched run is explicitly in progress

- **WHEN** `execute_analysis` starts a new workflow
- **THEN** its model-visible result contains the run id and `status: "in_progress"`

#### Scenario: Deduplicated active launch is explicitly in progress

- **GIVEN** the requested plan or ad hoc invocation already has a non-terminal run
- **WHEN** `execute_analysis` returns the existing run
- **THEN** its model-visible result contains the existing run id and `status: "in_progress"`

#### Scenario: Wait cutoff ends inspection for the turn

- **GIVEN** a run that is in progress
- **WHEN** the agent inspects it
- **THEN** the result carries `inspectionState: "in_progress"` at once, and the call does not wait

## REMOVED Requirements

### Requirement: Run completion remains pull-only

**Reason**: The end of a run is an item of the inbox of each subscribed thread, and the item wakes a free thread.

**Migration**: A host reads the end of a run from the thread stream. The `[Run Activity]` record stays.

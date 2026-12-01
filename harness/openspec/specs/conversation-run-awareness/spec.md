# Conversation Run Awareness

## Purpose

Keep conversation agents accurately informed about asynchronous analysis work without persisting ephemeral activity or waking the agent on completion.

## Requirements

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

### Requirement: The prompt reads an approval record as a started run

The conversation prompt MUST state that an approval record in the thread means that the run of that plan started. The rule MUST be part of the constant prompt of the conversation agent, thus the prompt stays a function of the agent type only. The rule names no plan id, no run id, and no time.

#### Scenario: The prompt carries the approval rule

- **WHEN** the conversation agent is assembled
- **THEN** its system prompt states that an approval record means that the run of that plan started
- **AND** the system prompt is the same for each thread

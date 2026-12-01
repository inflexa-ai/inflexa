# sub-agent-workflows Specification

## Purpose
A sub-agent runs as a child workflow of the workflow of its caller. Each of its calls is a checkpoint, and two sub-agents of one reply run at the same time.

## Requirements

### Requirement: A sub-agent call inside a workflow is a child workflow

Inside a workflow, a tool that runs a sub-agent MUST start one child workflow for each call. The id of the child MUST come from the id of the caller workflow and the id of the tool call. Each model call and each tool call of the sub-agent MUST be a step of the child.

#### Scenario: A recovered planner does not call the model again

- **GIVEN** a planner child that completed two model calls before the host stopped
- **WHEN** the turn recovers
- **THEN** the planner gets the two replies from its checkpoints, and the provider gets no request for them

#### Scenario: A replayed caller finds the same child

- **WHEN** the caller workflow replays the tool call of a sub-agent that completed
- **THEN** the caller gets the result of the same child, and no second child starts

### Requirement: A child gives its usage to the total of the turn

The result of a child MUST carry the usage of its model calls. The caller MUST add that usage to the total of the turn. The input of a child MUST hold no credential of a request.

#### Scenario: The turn total holds the planner

- **WHEN** a turn starts a planner with `start_agent`, and the planner makes three model calls
- **THEN** the finish of the turn holds the tokens of the root calls and of the three planner calls

#### Scenario: A promoted planner reports its usage in its item

- **GIVEN** a planner that a user message promoted, and that makes three model calls after its turn ended
- **WHEN** the planner ends
- **THEN** the `call.done` item carries the usage of the three calls, and the finish of the turn does not hold them
- **AND** the ledger of the thread holds one row for each of the three calls

### Requirement: The sub-agents of one reply run at the same time

When one reply calls two sub-agents, the two children MUST run at the same time. A replay MUST give each call the result of its own child.

#### Scenario: Two analogy reports in one round

- **WHEN** the conversation agent calls `start_agent` with the role analogy two times in one reply
- **THEN** the two reasoners run at the same time, and each call gets its own report on a replay

### Requirement: A promoted child survives the stop of its turn

A stop of a turn MUST cancel each child of the turn that is not promoted. It MUST NOT cancel a promoted child. A stop of the background call of a promoted child MUST cancel the child, and its usage rows MUST stay.

#### Scenario: A stop cancels only the children that are not promoted

- **GIVEN** a turn with a promoted planner and an analogy child that is not promoted
- **WHEN** the host stops the turn
- **THEN** the analogy child is `CANCELLED`, and the planner continues

#### Scenario: A stop of the call cancels the child

- **GIVEN** a promoted planner that made two model calls
- **WHEN** the host stops the background call of the planner
- **THEN** the child is `CANCELLED`, the inbox holds one `call.canceled` item, and the ledger keeps the two usage rows

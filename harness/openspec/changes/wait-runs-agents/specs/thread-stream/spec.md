# Spec Delta

## ADDED Requirements

### Requirement: The stream of an instance thread gives its turns and its items

`ChatTurns.readThread` of an instance thread MUST give the turns of the instance with their frames, and the item events of its inbox, the same as for a conversation thread. A host MUST be able to list the instances of a thread with their handle, kind, thread id, and state.

#### Scenario: A host lists the instances of a thread

- **GIVEN** a conversation whose planner reported one plan
- **WHEN** the host lists the instances of the conversation
- **THEN** the list holds `planner-1` with the kind `planner`, the id of the planner thread, and the state `idle`

#### Scenario: A reader of the planner thread

- **GIVEN** a reader of the planner thread of a conversation
- **WHEN** a `start_agent` call runs a turn of the planner
- **THEN** the reader yields the `item` of the `agent.message`, the `turn-started` of the turn, its frames, and its `turn-ended`

### Requirement: An item event names its sender

The `item` event MUST carry the source of the item, beside the id, the kind, and the state. Thus a client of the parent stream and a client of the instance stream can draw each message between the two threads.

#### Scenario: An ask in the parent stream

- **GIVEN** a reader of a conversation thread
- **WHEN** its planner asks a question
- **THEN** the reader yields an `item` of the kind `agent.ask` whose source names the planner instance

### Requirement: An attention of an approval names its background item

The attention `approval` MUST carry `workId` when a promoted call of the thread waits on the ask or the pause: the workflow that asks or pauses is the child workflow of the call, or a workflow under it. `workId` MUST be the `id` of the background item of that call, thus a client finds the row of the item by equality. When the turn itself asks or pauses, and for the attention `results`, `workId` MUST be absent.

#### Scenario: A promoted planner asks for an approval

- **GIVEN** a promoted planner whose workflow raises an ask
- **WHEN** the host reads the attention of the thread
- **THEN** the attention is `approval`, and its `workId` equals the `id` of the background item of the planner call

#### Scenario: The turn asks

- **GIVEN** a turn that raises an ask in its own workflow
- **WHEN** the host reads the attention of the thread
- **THEN** the attention is `approval` with no `workId`

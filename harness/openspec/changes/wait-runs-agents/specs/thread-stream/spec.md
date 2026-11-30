# Spec Delta

## ADDED Requirements

### Requirement: The stream of an instance thread gives its turns and its items

`ChatTurns.readThread` of an instance thread MUST give the turns of the instance with their frames, and the item events of its inbox, the same as for a conversation thread. A host MUST be able to list the instances of a thread with their handle, kind, thread id, and state.

#### Scenario: A host lists the instances of a thread

- **GIVEN** a conversation whose planner reported one plan
- **WHEN** the host lists the instances of the conversation
- **THEN** the list holds `planner` with the kind `planner`, the id of the planner thread, and the state `idle`

#### Scenario: A reader of the planner thread

- **GIVEN** a reader of the planner thread of a conversation
- **WHEN** a `generate_plan` call runs a turn of the planner
- **THEN** the reader yields the `item` of the `agent.message`, the `turn-started` of the turn, its frames, and its `turn-ended`

### Requirement: An item event names its sender

The `item` event MUST carry the source of the item, beside the id, the kind, and the state. Thus a client of the parent stream and a client of the instance stream can draw each message between the two threads.

#### Scenario: An ask in the parent stream

- **GIVEN** a reader of a conversation thread
- **WHEN** its planner asks a question
- **THEN** the reader yields an `item` of the kind `agent.ask` whose source names the planner instance

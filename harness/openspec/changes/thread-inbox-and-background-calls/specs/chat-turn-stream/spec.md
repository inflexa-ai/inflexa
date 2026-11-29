# Spec Delta

## MODIFIED Requirements

### Requirement: The stream of a turn carries the user message

The turn MUST write the `message-start` of the user message before the first frame of the reply. The frame MUST carry the sanitized user text, which is the text that the model gets. When the open of the turn names an author, the frame MUST also carry that author. The turn stores the same author on its user row. The turn stores the user message only with its first round, thus the stream is the only source of it before that round.

A user message that the turn takes at a later boundary MUST get its own `message-start` frame. A notification item that the turn takes at a later boundary MUST get the same frame, with the author system and the kind of the item. The frame comes before the frames of the request that holds it. The frame carries the id of the item, its text, and its author. A turn with the origin `notification` writes no user `message-start` for its opening.

The fold of the frames MUST give the user message with the id of the stream and its text. When the frame carries an author, the folded message MUST carry it too. A frame of a turn with no author MUST carry no author key.

#### Scenario: A client attaches to a turn that paused on its first request

- **GIVEN** a turn whose first model request waits in a pause, and a client that has no message of the turn
- **WHEN** the client reads the turn by its id, and folds the frames with `applyChatFrame`
- **THEN** the fold holds the user message with the id of the stream and the sanitized user text

#### Scenario: A second read gives the same user message

- **GIVEN** a turn that ended with a reply
- **WHEN** a client reads the turn again from its start
- **THEN** the fold holds one user message, with the same id and text as the fold of the first read

#### Scenario: The user frame names the author

- **GIVEN** a turn that a host opens with the author `u1`
- **WHEN** a client reads the turn before its first round is stored
- **THEN** the user `message-start` frame carries the author `u1`
- **AND** the fold holds the user message with the author `u1`

#### Scenario: A turn with no author

- **GIVEN** a turn that a host opens with no author
- **WHEN** a client reads the turn
- **THEN** the user `message-start` frame has no author key

#### Scenario: A mid-turn message gets its own frame

- **GIVEN** a turn that takes a second user message at a step boundary
- **WHEN** a client reads the turn
- **THEN** the stream holds a second user `message-start` with the id of the item, before the frames of the request that holds it

### Requirement: The stream of a turn includes the frames of its sub-agents

A sub-agent of a turn writes to the stream of its own workflow. The stream of the caller MUST name the child workflow when the child starts. The reader of a turn MUST merge the frames of each child that the turn names, and each frame keeps its source. When a child is promoted, the reader of the turn MUST stop its merge of that child at the promote. The read of the turn MUST end with the turn, and not wait for a promoted child.

#### Scenario: The planner streams under the conversation agent

- **WHEN** the conversation agent calls `generate_plan`, and the planner calls tools
- **THEN** the reader of the turn gives the tool frames of the planner, with the call path of the conversation agent and then the planner

#### Scenario: A promoted planner does not hold the read

- **GIVEN** a turn whose planner call was promoted
- **WHEN** the turn ends and the planner still runs
- **THEN** the read of the turn ends with the `finish` frame of the turn, and the later frames of the planner are not in it

## ADDED Requirements

### Requirement: The frames of a turn carry its origin

The first frame of a turn MUST carry the origin of the turn, `user` or `notification`. A reader that folds the frames MUST give the origin with the turn.

#### Scenario: A wake turn names its origin

- **WHEN** a client reads a turn that a `call.done` item started
- **THEN** the first frame carries the origin `notification`

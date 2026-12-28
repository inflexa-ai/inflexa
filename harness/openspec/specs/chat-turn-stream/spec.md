# chat-turn-stream Specification

## Purpose
The durable stream of a chat turn. The turn writes its frames to the stream of its workflow, and a host reads them, live or again after a lost connection.

## Requirements

### Requirement: A turn writes each frame to its durable stream

A chat turn MUST write each fact that a host shows to the durable stream of its workflow. The reader of the harness MUST give the host frames with the shape of `toChatFrame`. A frame carries the source of its event: the agent, the call path, and the id of the tool call that runs a sub-agent. The turn MUST write its own end, thus the reader gives `finish` or `error`. A host MUST NOT write to the stream of a turn.

#### Scenario: A client gets no tool payload

- **WHEN** a tool call of a turn returns its output
- **THEN** the frames that the reader gives hold the name, the detail, the outcome, and the duration of the call
- **AND** they hold no raw input and no raw output of the call
- **AND** they hold a shown value of the call only when the view of the tool declares it

#### Scenario: A host reads the whole turn

- **WHEN** a turn ends with a reply
- **THEN** its stream holds the text of the reply, the start and the end of each tool call, and one `finish` frame at the end

#### Scenario: A failed turn ends with an error frame

- **WHEN** a model call of the turn fails after its retries
- **THEN** the last frame of the stream is `error` with the reason of the failure

### Requirement: The model calls of a turn stream their text live

The turn workflow MUST write the text of each model call of its root loop to the durable stream while the call runs. A reader of the turn MUST get the text of a call while the call runs, and not only after it ends. A loop has a live reader of its text when it gives `onText`. Only such a loop binds its model calls as live. The turn workflow gives `onText` to its display recorder.

A live call retries a failed attempt only before its first output part, because a reader saw each part after it. A failure after that part ends the request, and the turn pauses or fails as the work-pause spec says. A loop with no live reader, for example a sub-agent or a sandbox step, keeps the retry of a whole attempt.

#### Scenario: A reader gets the text before the call ends

- **GIVEN** a turn workflow whose model call streams a first text and then waits before the rest of its reply
- **WHEN** a host reads the turn during the wait
- **THEN** the read gives the first text before the model call ends

#### Scenario: A failure after a text pauses the turn

- **GIVEN** a turn workflow whose model call fails with a retryable error after a text
- **WHEN** the turn gets the failure
- **THEN** the turn pauses with the cause `outage`, and the stream of the turn keeps the text

### Requirement: The text of a rerun model call shows one time

The text frames of a model call MUST carry the attempt of the call. When a recovery runs a model call again, a read that starts after the recovery MUST show only the text of the last attempt for that message.

A read that gave the text of an attempt, and then gets the text of a new attempt of the same model step, MUST give a `text-superseded` frame before the new text. The frame carries the source of the root agent and `length`. The value of `length` is the length of the text that the read gave for the earlier attempt, in UTF-16 code units.

#### Scenario: A crash during a reply

- **GIVEN** a model call that streamed half of its text, and then the host stopped
- **WHEN** the turn recovers and the call runs again
- **THEN** a read after the recovery shows the text of the second attempt one time, and not the half text of the first

#### Scenario: A read during a recovery drops the half text

- **GIVEN** a read that gave the half text of a model call, and then the host of the turn stopped before the call ended
- **WHEN** the turn recovers and the second attempt streams its reply
- **THEN** the read gives a `text-superseded` frame whose `length` is the length of the half text, and then the text of the second attempt
- **AND** the fold of the read with `applyChatFrame` holds the text of the second attempt one time, and not the half text

### Requirement: A reader reads a turn again from its start

A host MUST be able to read the frames of a turn by the turn id, live, until the terminal frame or the end of the workflow. A second read of the same turn MUST give the same frames from the start. The fold of the frames of a second read MUST give the same messages as the fold of a first read.

#### Scenario: A client connects again

- **GIVEN** a client that lost its connection during a turn
- **WHEN** the client reads the turn again by its id
- **THEN** it gets each frame from the start, then the frames that come after, and its fold gives the same messages as a client that never lost its connection

### Requirement: A read that a host stops ends at once

When a host stops a read of a turn, the read MUST end without a wait for the next write of the turn. A host stops a read when it leaves its loop over the frames, for example with `break` or `return`. This also applies to a turn that waits in a pause, and to a model call that waits for its first token.

After the stop, the read MUST NOT start a new read of the stream of the turn, or of the stream of a sub-agent. A read of the stream that is in progress at the stop MUST end within 5 seconds, also when the turn writes nothing more. A database that does not answer is the one exception. DBOS holds each query until the database answers again. Thus the read then ends at the first answer of the database after the 5 seconds.

#### Scenario: A host leaves a read of a paused turn

- **GIVEN** a turn that waits in a pause, and a host that read its frames up to the pause
- **WHEN** the host leaves its loop over the frames
- **THEN** the loop ends before the turn writes again

#### Scenario: A stopped read ends its reads of the stream

- **GIVEN** a read of a turn that writes nothing more, and a database that answers
- **WHEN** the host stops the read
- **THEN** the read starts no new read of the stream
- **AND** the read of the stream that is in progress ends within 5 seconds

### Requirement: The stream of a turn includes the frames of its sub-agents

A sub-agent of a turn writes to the stream of its own workflow. The stream of the caller MUST name the child workflow when the child starts. The reader of a turn MUST merge the frames of each child that the turn names, and each frame keeps its source. When a child is promoted, the reader of the turn MUST stop its merge of that child at the promote. The read of the turn MUST end with the turn, and not wait for a promoted child.

A read from an offset MUST give the frames of each child whose call was open at the offset, from the start of the child, also when the child ended before the read. A child whose call ended before the offset gives no frame. The read MUST NOT wait for a child that a record before the offset named and that has no workflow.

#### Scenario: The planner streams under the conversation agent

- **WHEN** the conversation agent starts a planner with `start_agent`, and the planner calls tools
- **THEN** the reader of the turn gives the tool frames of the planner, with the call path of the conversation agent and then the planner

#### Scenario: A promoted planner does not hold the read

- **GIVEN** a turn whose planner call was promoted
- **WHEN** the turn ends and the planner still runs
- **THEN** the read of the turn ends with the `finish` frame of the turn, and the later frames of the planner are not in it

#### Scenario: A planner ends while the client is away

- **GIVEN** a client that lost its connection while a planner of the turn ran
- **WHEN** the planner ends, and the client then reads the turn from its offset
- **THEN** the read gives the frames of the planner, the last ones included, before the turn ends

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

### Requirement: The stream of a turn carries each retry of a model request

The turn MUST write each `data-model-retry` part of a model request to the durable stream of the workflow that runs the request. Each reader of the turn MUST get each retry part that the stream holds. A reader that opens during the retries of a request MUST get the earlier parts in order, and then each later part. The fold of the frames of a reader thus shows the newest retry of the request. The stored transcript of the turn MUST NOT hold a `data-model-retry` part.

#### Scenario: A reader that opens before the retries

- **GIVEN** a turn whose model request fails with `503` two times, and then gives a reply
- **WHEN** a client reads the turn by its id before the first retry
- **THEN** the client gets two `data-model-retry` parts with the same request id and the retries 1 and 2
- **AND** the client gets each part when the turn writes it

#### Scenario: A reader that opens during the retries

- **GIVEN** a turn whose model request waits for its second retry
- **WHEN** a client reads the turn by its id
- **THEN** the client gets the `data-model-retry` part of the first retry from the start of the stream
- **AND** the client gets the part of the second retry when the turn writes it

#### Scenario: The transcript holds no retry

- **GIVEN** a turn whose model request needed a retry, and then gave a reply
- **WHEN** the turn ends
- **THEN** the stored messages of the turn hold no `data-model-retry` part

### Requirement: The frames of a turn carry its origin

The first frame of a turn MUST carry the origin of the turn, `user` or `notification`. A reader that folds the frames MUST give the origin with the turn.

#### Scenario: A wake turn names its origin

- **WHEN** a client reads a turn that a `call.done` item started
- **THEN** the first frame carries the origin `notification`

### Requirement: A reader reads a turn from an offset

`ChatTurns.read(turnId, { offset? })` MUST start at the given frame offset of the turn stream, and it MUST yield no frame before the offset. Each frame that the reader yields MUST carry its offset. A read with no offset MUST start at the first frame.

#### Scenario: A read from the middle

- **GIVEN** a turn whose stream holds 20 frames
- **WHEN** the host reads from the offset of the twelfth frame
- **THEN** the read yields the frames from the twelfth one, each with its offset

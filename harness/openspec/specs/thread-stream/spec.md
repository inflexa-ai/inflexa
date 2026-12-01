# thread-stream Specification

## Purpose
TBD - created by archiving change wait-runs-agents. Update Purpose after archive.

## Requirements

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

### Requirement: A host reads the events of a thread in order

`ChatTurns.readThread(threadId, { after?, signal })` MUST yield the events of the thread in order: `turn-started`, each frame of the turn, `turn-ended`, `item`, and `background-item`. Each event MUST carry the turn id when it belongs to a turn, and the cursor after it. The read MUST take a turn in flight from the claim of the thread before the turn has a record. The read MUST follow a turn in flight live, it MUST wait for the next turn after a turn ends, and it MUST end when the signal aborts.

#### Scenario: A reader sees a wake turn live

- **GIVEN** a reader of a thread with no turn in flight
- **WHEN** a `call.done` item starts the turn `notify-<itemId>`
- **THEN** the reader yields `turn-started` with the origin `notification`, then the frames of that turn, then `turn-ended`

#### Scenario: A reader sees two turns in order

- **GIVEN** a reader that started before a user turn
- **WHEN** the user turn ends and a second user turn starts
- **THEN** the reader yields the events of the first turn, then `turn-started` of the second turn, with no frame of the second turn before the `turn-ended` of the first

### Requirement: Each turn event names its turn

`turn-started` MUST carry the turn id, its origin, and its open time. `turn-ended` MUST carry the turn id and the outcome of the turn. A frame event MUST carry the turn id and the frame as the turn stream holds it.

#### Scenario: The start and the end of a turn

- **WHEN** a user turn opens and later ends with `done`
- **THEN** the reader yields `turn-started` with the origin `user` and the open time, and `turn-ended` with the outcome `done`

### Requirement: A read continues from a cursor

The cursor MUST hold the id of the turn, the record offset inside the turn, the index of the last frame inside that record, the length of the text of the current model attempt that the client got, the sequence of the last item event, the sequence of the last background event, and the sequence of the last call part. The record offset after the `turn-ended` of a turn MUST be `-1`. A read with `after` MUST yield no event at or before the cursor, and it MUST yield each event after it.

#### Scenario: A cursor from a closed turn

- **GIVEN** a cursor at the `turn-ended` of a turn, and a later turn
- **WHEN** a read starts with that cursor
- **THEN** the read yields the `turn-started` of the later turn first

### Requirement: A read continues inside a turn

A read with `after` inside a turn MUST continue the stream of that turn at the record offset, also when the turn has no record. It MUST skip the frames of that record up to and including the frame index. When a recovery runs the model step of the shown text again, the read MUST remove that length of text with a `text-superseded` frame.

#### Scenario: A reconnect replays nothing twice

- **GIVEN** a reader that received 10 frames of a turn and stopped
- **WHEN** a new read starts with the cursor of the tenth frame
- **THEN** the read yields the eleventh frame first

#### Scenario: A reconnect inside a record

- **GIVEN** a record of the turn stream that holds 3 frames, and a cursor at the frame index 1 of that record
- **WHEN** a read starts with that cursor
- **THEN** the read yields the third frame of that record first

#### Scenario: A reconnect inside a turn with no record

- **GIVEN** a cursor inside the first request of a turn, before its record exists
- **WHEN** a read starts with that cursor
- **THEN** the read yields the next frame of that turn, and no `turn-started`

#### Scenario: A removed text after a reconnect

- **GIVEN** a cursor after 2 characters of the text of a model attempt
- **WHEN** a recovery runs that model step again, and a read starts with that cursor
- **THEN** the read yields `text-superseded` with the length 2 before the text of the new attempt

### Requirement: A read with no cursor starts at the turn in flight

A read with no `after` MUST start at the turn in flight or at the next turn, and it MUST yield the live background items first as a snapshot.

#### Scenario: A first read during a turn

- **GIVEN** a turn in flight
- **WHEN** a read starts with no cursor
- **THEN** the read yields the running background items, then the `turn-started` of the turn in flight

### Requirement: A host reads the cursor of a thread before its page

`ChatTurns.threadCursor(threadId)` MUST give the cursor after the `turn-ended` of the latest turn record of the thread, with the latest sequences of the items, the calls, and the call parts. A read with that cursor MUST yield each turn that started after the latest record.

#### Scenario: A turn between the page and the stream

- **GIVEN** a host that reads the cursor of a thread, and then its page
- **WHEN** a turn starts and ends before the host opens the stream with that cursor
- **THEN** the stream yields the `turn-started` of that turn first

### Requirement: An item event gives the delivery state of a message

The stream MUST yield `item` with the item id, its kind, and its state for each item that changed after the cursor. The state is the state of the item when the reader reads it: `queued` after the put, `taken` with the turn id and the step after a take, `withdrawn` after a withdraw, `returned` after a stop returns it to the inbox. A reader that reads after two changes of one item gets the latest state one time.

#### Scenario: A queued message is taken at a boundary

- **GIVEN** a running turn, and a message that `open` queued
- **WHEN** the turn takes the message at its next step boundary
- **THEN** the stream yields `item` with the state `taken`, the turn id, and the step, after the frames of the request before the boundary

#### Scenario: Two fast changes give the latest state

- **GIVEN** a reader of a thread, and a message that `open` queued
- **WHEN** the host withdraws the message before the reader reads the queue
- **THEN** the stream yields `item` with the state `withdrawn`, and it can omit the state `queued`

### Requirement: A background event gives the descriptor of a call

The stream MUST yield `background-item` with the descriptor of each background call whose row changed after the cursor: at the promote, at each end state, and at a stop. The descriptor is the state of the call when the reader reads it, and a reader that reads after two changes gets the latest state one time.

#### Scenario: A promote and an end

- **GIVEN** a reader of a thread, and a turn with a running call
- **WHEN** a message promotes the call, and later the call ends
- **THEN** the stream yields `background-item` with the state `running`, then `background-item` with the state `done`, the end time, and the summary as the detail, when the reader reads between the changes

### Requirement: The background descriptor names the call

The descriptor MUST hold the id, the short id, the kind (`call` or `child`), the state, the title, the start time, the deadline when one exists, the end time when ended, the tool call id, the turn id, the id of the turn that took its end item when known, and the permitted actions.

#### Scenario: A running call with a deadline

- **GIVEN** a promoted call with a deadline
- **WHEN** the host reads its descriptor
- **THEN** the descriptor holds the state `running`, the deadline, and the action `stop`

### Requirement: The stream gives the parts of a promoted call

The stream MUST yield `call-part` with the call id and the part for each part that a promoted call emits after its promote, in the order of the event sequence with the `item` and `background-item` events. The read MUST be bounded by an index on the thread and the sequence.

#### Scenario: The progress of a background card

- **GIVEN** a reader of a thread, and a promoted call
- **WHEN** the call emits two parts, and a second read starts with the cursor of the first part
- **THEN** the first read yields both parts as `call-part`, and the second read yields the second part first

### Requirement: The attention of a thread gives why it waits for a person

`ChatTurns.attentionOf(threadId)` MUST give the attention of the thread, derived from the rows that exist, or `null`. The reason `approval` MUST come first: a pending ask of the thread, or a paused work of the thread, with the cause of the pause as `what`. The reason `results` MUST come next: a thread whose wake waits for the next conversation of a person, with the title of its newest new item as `what`. The reason `ask` is reserved for messages between agents, and nothing gives it yet.

#### Scenario: A held wake item

- **GIVEN** a wake item on a thread with no credential
- **WHEN** the host reads the attention of the thread
- **THEN** the attention is `results` with the title of the item, and a later turn of a person clears it

#### Scenario: A credential pause

- **GIVEN** a turn that pauses on its credential
- **WHEN** the host reads the attention of the thread
- **THEN** the attention is `approval` with the cause `credential`

### Requirement: The stream and the work give the attention

The stream MUST yield `attention` when the attention of the thread changes. `WorkSurface.attention(analysisId)` MUST give the same attention for each thread of the analysis that waits.

#### Scenario: The needs-you section

- **GIVEN** a thread of an analysis whose attention is `results`
- **WHEN** the host lists the attention of the analysis
- **THEN** the list holds the thread with the same attention, and a reader of the thread got the event `attention`

### Requirement: A host lists the background items of a thread

`ChatTurns.backgroundOf(threadId)` MUST give the descriptors of the running calls of the thread and of the calls that ended in the last 24 hours, newest first, at most 50. The read MUST be bounded by an index on the thread.

#### Scenario: The first paint of a thread

- **GIVEN** a thread with two running calls and one call that ended an hour ago
- **WHEN** the host lists the background items
- **THEN** the list holds the three descriptors, the running ones first

### Requirement: The thread signal wakes a reader

A thread signal MUST go out after the commit of a turn record open, a turn record close, an item state change, and a background call change. A reader of the thread MUST wake on the signal, and it MUST run a fallback read on a timer.

#### Scenario: A reader in another process wakes

- **GIVEN** a reader of a thread in one process
- **WHEN** a turn starts on the thread in another process
- **THEN** the reader yields `turn-started` within 100 ms

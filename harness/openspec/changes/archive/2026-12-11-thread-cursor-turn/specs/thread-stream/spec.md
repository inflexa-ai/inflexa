# Spec Delta

## ADDED Requirements

### Requirement: A cursor names a turn of its thread

A read with `after` MUST follow the turn of the cursor only when that turn is of the thread. A turn is of the thread when one of these is true:

- The thread has a record of the turn.
- The thread exists and is not archived, and the input of the workflow of the turn names the thread and the analysis of the thread.

A read MUST take the claimed turn of a thread only when that turn is of the thread, also with no `after`.

When the turn of the cursor is not of the thread, the read MUST give no event of that turn, and no value that comes from it. The read MUST NOT fail. It MUST give each turn of the thread that has a record, from the first one, then the claimed turn and the later turns live, and it MUST keep the item, call, and part sequences of the cursor. The cursor of each event after that MUST name a turn of the thread, or no turn.

A read with a cursor that has no turn MUST start before the first turn of the thread. A text whose turn id holds a NUL character MUST NOT decode to a cursor.

#### Scenario: A cursor of a turn of a different thread

- **GIVEN** a thread with two turns, and a turn of a different thread
- **WHEN** a read of the first thread starts with a cursor inside the turn of the different thread, or at its end
- **THEN** the read yields the `turn-started` of the first turn of the thread, and then each later turn of the thread
- **AND** no event and no cursor of the read names the turn of the different thread

#### Scenario: A thread with no turn

- **GIVEN** a thread with no turn, and a cursor of a turn of a different thread
- **WHEN** a read starts with that cursor
- **THEN** the read stays open with no turn event, and it yields the next turn of the thread from its `turn-started`

#### Scenario: A cursor of a turn with a record

- **GIVEN** a cursor inside a turn that ended, whose record is in the thread
- **WHEN** a read starts with that cursor
- **THEN** the read continues with the next frame of that turn

#### Scenario: A cursor of the claimed turn with no record

- **GIVEN** a cursor inside the claimed turn of the thread, before the record of the turn exists
- **WHEN** a read starts with that cursor
- **THEN** the read continues with the next frame of that turn

#### Scenario: A cursor of the claimed turn with no workflow

- **GIVEN** a thread with an earlier turn, and a claimed turn whose workflow did not start yet
- **WHEN** a read starts with a cursor of the claimed turn, and then the workflow starts
- **THEN** the read yields the `turn-started` of the earlier turn first, and then the claimed turn from its `turn-started`

#### Scenario: The first turn of a new conversation

- **GIVEN** a reader of a thread that has no row yet
- **WHEN** the first message opens the thread and starts its turn
- **THEN** the reader yields the `turn-started` and the frames of that turn during the turn

#### Scenario: The live turn of an agent instance

- **GIVEN** a planner, a run agent, or a step whose turn runs and has no record
- **WHEN** a read of its thread starts with no cursor, or with a cursor that has no turn
- **THEN** the read yields the `turn-started` of that turn during the turn

#### Scenario: A cursor of a turn that ended with no record

- **GIVEN** a turn that ended with no record, whose claim is gone, and a later turn
- **WHEN** a read starts with the cursor at the end of the first turn
- **THEN** the read yields the `turn-started` of the later turn first

#### Scenario: A cursor inside a turn of an agent instance that ended with no record

- **GIVEN** a cursor inside the turn of a step or of a planner, which ended with no record, and whose claim is gone
- **WHEN** a read of the thread of the instance starts with that cursor
- **THEN** the read continues with the next frame of that turn, and it yields its `turn-ended`

#### Scenario: A claimed turn whose workflow is of a different thread

- **GIVEN** a claim that names a workflow whose input names a different thread
- **WHEN** a read of the thread starts, with a cursor or with no cursor
- **THEN** the read gives nothing of that workflow, and it yields the next turn of the thread

#### Scenario: The thread does not agree with the workflow

- **GIVEN** a workflow whose input names a thread that has no row, that is archived, or that is of a different analysis
- **WHEN** a read of that thread starts with a cursor of that workflow
- **THEN** the read gives nothing of that workflow

#### Scenario: A turn id that is no text of the database

- **WHEN** a host decodes a cursor whose turn id holds a NUL character
- **THEN** the text is no cursor

## MODIFIED Requirements

### Requirement: A host reads the events of a thread in order

`ChatTurns.readThread(threadId, { after?, signal })` MUST yield the events of the thread in order: `turn-started`, each frame of the turn, `turn-ended`, `item`, and `background-item`. Each event MUST carry the turn id when it belongs to a turn, and the cursor after it. The read MUST take a turn in flight of the thread from the claim of the thread before the turn has a record. The read MUST follow a turn in flight live, it MUST wait for the next turn after a turn ends, and it MUST end when the signal aborts.

#### Scenario: A reader sees a wake turn live

- **GIVEN** a reader of a thread with no turn in flight
- **WHEN** a `call.done` item starts the turn `notify-<itemId>`
- **THEN** the reader yields `turn-started` with the origin `notification`, then the frames of that turn, then `turn-ended`

#### Scenario: A reader sees two turns in order

- **GIVEN** a reader that started before a user turn
- **WHEN** the user turn ends and a second user turn starts
- **THEN** the reader yields the events of the first turn, then `turn-started` of the second turn, with no frame of the second turn before the `turn-ended` of the first

### Requirement: A read continues inside a turn

A read with `after` inside a turn of the thread MUST continue the stream of that turn at the record offset, also when the turn has no record. It MUST skip the frames of that record up to and including the frame index. When a recovery runs the model step of the shown text again, the read MUST remove that length of text with a `text-superseded` frame.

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

### Requirement: A read continues from a cursor

The cursor MUST hold the id of the turn, the record offset inside the turn, the index of the last frame inside that record, the length of the text of the current model attempt that the client got, the sequence of the last item event, the sequence of the last background event, and the sequence of the last call part. The record offset after the `turn-ended` of a turn MUST be `-1`. When the turn of the cursor is of the thread, or the cursor has no turn, a read with `after` MUST yield no event at or before the cursor, and it MUST yield each event after it.

#### Scenario: A cursor from a closed turn

- **GIVEN** a cursor at the `turn-ended` of a turn, and a later turn
- **WHEN** a read starts with that cursor
- **THEN** the read yields the `turn-started` of the later turn first

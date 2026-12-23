## MODIFIED Requirements

### Requirement: A host reads the events of a thread in order

`ChatTurns.readThread(threadId, { after?, signal })` MUST yield the events of the thread in order: `turn-started`, each frame of the turn, `turn-ended`, `item`, and `background-item`. Each event MUST carry the turn id when it belongs to a turn, and the cursor after it. The read MUST take a turn in flight of the thread from the claim of the thread before the turn has a record. The read MUST follow a turn in flight live, it MUST wait for the next turn after a turn ends, and it MUST end when the signal aborts.

#### Scenario: A reader sees a wake turn live

- **GIVEN** a reader of a thread with no turn in flight
- **WHEN** a `call.done` item starts a wake turn
- **THEN** the reader yields `turn-started` with the origin `notification`, then the frames of that turn, then `turn-ended`

#### Scenario: A reader sees two turns in order

- **GIVEN** a reader that started before a user turn
- **WHEN** the user turn ends and a second user turn starts
- **THEN** the reader yields the events of the first turn, then `turn-started` of the second turn, with no frame of the second turn before the `turn-ended` of the first

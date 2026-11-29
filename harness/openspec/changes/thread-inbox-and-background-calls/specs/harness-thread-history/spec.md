# Spec Delta

## MODIFIED Requirements

### Requirement: The tail turn can be retracted

`retractLastTurn(threadId)` MUST remove the most recent turn of the thread in one transaction. It removes each row from the last turn-start `seq` onward, and each turn record whose `start_seq` is at or past that `seq`. It also removes each recorded message id whose `seq` is at or past that `seq`. A turn start is a row with the turn-start marker. A genuine user row with no marker is also a turn start, for a thread that was stored before the marker existed.

The retract obeys the append-only rule of the stored conversation. When the last turn goes, each earlier prefix stays byte-identical. Thus each earlier thinking block and each cache entry stays valid. The rule is: a later request never sees a changed earlier record. Only the last turn can go.

A thread whose rows hold no turn start MUST NOT change. The operation deletes nothing, and it reports the distinct outcome `no-user-turn`. A write of the harness cannot make such rows, and a refusal is better than a thread that the store empties in silence.

The operation MUST take the per-thread lock of `appendTurn` and `writeTurn`. Thus it removes a whole group, and never a part of a group that a write still makes. A host MUST NOT retract a turn whose status is `open`, because a later round of that turn would land after the cut.

The success value MUST give the count of the `messages` rows that the operation removed. A retract of an empty thread is the normal outcome `empty-thread`, not an error. The error channel MUST carry database faults only. The store MUST NOT remove a turn other than the tail, and it MUST NOT remove one message.

#### Scenario: Retract restores the pre-append thread

- **GIVEN** a thread with stored turns, and then one more `appendTurn` of one user message
- **WHEN** `retractLastTurn` is called
- **THEN** the appended rows are gone, and `loadRecent` gives what it gave before that append

#### Scenario: A multi-row tail turn is removed whole

- **GIVEN** a thread whose most recent turn has more than one row: the user input, the context records, the assistant steps, and the tool results
- **WHEN** `retractLastTurn` is called
- **THEN** each row of that turn is gone, and the turn before it becomes the tail

#### Scenario: A loop-synthesized message is not a cut point

- **GIVEN** a tail turn with a message that the loop synthesized in the middle of the turn, to continue a truncated reply
- **WHEN** `retractLastTurn` is called
- **THEN** the store removes the whole turn from its real head, and never from the synthesized message onward

#### Scenario: A retract removes the turn record

- **GIVEN** a closed chat turn at the tail of a thread
- **WHEN** `retractLastTurn` is called
- **THEN** no row and no turn record of that turn remains

#### Scenario: A retract removes the message ids of the turn

- **GIVEN** a thread with two closed chat turns, each with a user message and an assistant message
- **WHEN** `retractLastTurn` removes the second turn
- **THEN** no recorded message id of the second turn remains, and each recorded message id of the first turn stays

#### Scenario: The earlier turns stay byte-identical

- **GIVEN** a thread with two closed chat turns
- **WHEN** `retractLastTurn` removes the second turn
- **THEN** each row of the first turn is byte-identical to its state before the retract, and its turn record does not change

#### Scenario: Retracting an empty thread is a normal outcome

- **GIVEN** a thread with no rows
- **WHEN** `retractLastTurn` is called
- **THEN** it succeeds with the outcome `empty-thread`, and it gives no `DbError`

#### Scenario: A thread without a user-start row is refused

- **GIVEN** a thread whose rows hold no user-role message
- **WHEN** `retractLastTurn` is called
- **THEN** no row goes, and the outcome is `no-user-turn`

#### Scenario: Retract never removes part of a concurrently appending turn

- **GIVEN** a write of a group with more than one row, in a race with `retractLastTurn` on the same thread
- **WHEN** both complete
- **THEN** the thread holds the whole group or none of it, and never a part of it

#### Scenario: A mid-turn user message is not a cut point

- **GIVEN** a tail turn that holds two user rows, and only the first one carries the turn-start marker
- **WHEN** `retractLastTurn` is called
- **THEN** the store removes the whole turn from the marked row, and the second user row goes with it

#### Scenario: A wake turn is its own turn

- **GIVEN** a thread whose tail is a turn with the origin `notification`, after a closed user turn
- **WHEN** `retractLastTurn` is called
- **THEN** only the wake turn goes, and the user turn before it stays

## ADDED Requirements

### Requirement: A turn starts at a turn-start marker

The reader of the turn boundaries MUST read a row with the turn-start marker as a turn start. The display paging, the token window, and the retract MUST use the same definition. A user row with no marker in a thread that was stored before this change MUST also read as a turn start. A user row with no marker in a turn that holds a marked row MUST NOT read as a turn start.

#### Scenario: Paging groups by the marker

- **GIVEN** a thread with one turn that holds two user rows, the first one marked
- **WHEN** the display read pages the thread
- **THEN** the page holds the two user rows and the reply in one turn

#### Scenario: An old thread keeps its boundaries

- **GIVEN** a thread stored before the marker existed, with three genuine user rows and no marker
- **WHEN** the display read pages the thread
- **THEN** the page holds three turns

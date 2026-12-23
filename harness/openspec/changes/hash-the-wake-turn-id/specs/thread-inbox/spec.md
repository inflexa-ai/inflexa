## MODIFIED Requirements

### Requirement: An item on a free thread starts a turn

A new item with the wake flag on a thread with no turn MUST claim the thread and start a turn. The id of the turn MUST derive from the id of the item, thus a second claim for the same item starts no second turn. The text of the item id MUST NOT be a part of the turn id, because a host names the message of a person: each turn id has one length, thus the id of a sub-agent of one turn is never the id of a different turn or of its sub-agent. A new item without the wake flag MUST stay `new` until a turn takes it. An item whose wake turn ended without it stays new with no wake flag, and the thread waits for a person.

#### Scenario: A notification wakes a free thread

- **GIVEN** a thread with no turn
- **WHEN** a background call ends and writes an item with the wake flag
- **THEN** one turn starts with the origin `notification`, and its first request holds the item and no user message

#### Scenario: A claim after a crash starts one turn

- **GIVEN** a writer that put an item and crashed before its claim
- **WHEN** the writer recovers and claims again
- **THEN** one turn exists for the item

#### Scenario: The ids of two threads meet as text

- **GIVEN** the item `m` on one thread and the item `m-b` on a different thread
- **WHEN** the wake turn of `m` starts a sub-agent for the call `b-c`, and the wake turn of `m-b` starts one for the call `c`
- **THEN** each turn gets its own sub-agent, and a stop of one turn does not reach the sub-agent of the other turn

#### Scenario: An item without the wake flag waits

- **GIVEN** a thread with no turn
- **WHEN** a writer puts an item without the wake flag
- **THEN** no turn starts, and the next user turn takes the item with the message

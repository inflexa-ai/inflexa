# Spec Delta

## ADDED Requirements

### Requirement: The host names the message, and the open gives a disposition

`ChatTurns.open` MUST take the id of the user message from the host, and it MUST use it as the id of the inbox item. A second open with the same id MUST change nothing, and it MUST give the same result as the first one. The result `started` and the result `queued` MUST both carry the turn id and the item id. The host answers its client with the message id, the turn id, and the disposition, and it gives no stream.

#### Scenario: A resend is a no-op

- **GIVEN** an open with the message id `m-1` that gave `started`
- **WHEN** the host opens again with `m-1` and the same text
- **THEN** the result is `started` with the same turn id, and the thread holds one item `m-1`

#### Scenario: A queued open names its item

- **GIVEN** a running turn
- **WHEN** the host opens with the message id `m-2`
- **THEN** the result is `queued` with the running turn id and the item id `m-2`

### Requirement: The turn record names its turn

The record of a turn in `cortex_thread_turns` MUST hold the id of the turn workflow from its open. A record stored before this change has no turn id. A thread reader starts at the turn in flight or at the next turn, thus it never yields such a record.

#### Scenario: The record of a wake turn

- **WHEN** the turn `notify-<itemId>` opens
- **THEN** its turn record holds the turn id and the origin `notification`

### Requirement: The host withdraws a queued message

`ChatTurns.withdraw(threadId, messageId)` MUST withdraw a message of a person that is still new in the inbox of the thread, and it MUST send the signal of the thread. A message that a turn took MUST give `not_new`, and an id that names no message of the thread MUST give `not_found`.

#### Scenario: The person takes back a queued message

- **GIVEN** a running turn, and a message `m-2` that `open` queued
- **WHEN** the host withdraws `m-2`
- **THEN** the result is `withdrawn`, the thread stream yields `item` with the state `withdrawn`, and no turn takes `m-2`

#### Scenario: A taken message stays

- **GIVEN** a message that a turn took at a boundary
- **WHEN** the host withdraws it
- **THEN** the result is `not_new`

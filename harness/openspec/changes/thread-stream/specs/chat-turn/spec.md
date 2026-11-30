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

### Requirement: The host refuses the start of a turn with a hook

The process that runs a turn MUST call the hook `onTurnStarted` of the host with the analysis, the thread, the turn, and the origin, before the first model request of the turn. A recovery of the turn in another process MUST call it again, and it MUST take the answer of the first call. A throw of the first call MUST fail the turn before its open with the code `turn_start_refused`. The turn MUST write no row, it MUST withdraw the message of a person, and it MUST hold each wake item of the thread.

#### Scenario: A refused turn

- **GIVEN** a hook that throws
- **WHEN** a person opens a turn
- **THEN** the turn ends `failed` with the code `turn_start_refused`, it has no turn record, and its message is withdrawn

#### Scenario: A recovery calls the hook again

- **GIVEN** a turn whose process stops after a tool step
- **WHEN** a recovery runs the turn
- **THEN** the hook ran at least two times for the turn, and the turn ends `done`

### Requirement: The function of the host gives the credential of a thread, also async

`credentialFor` MUST be able to give a promise. The claim of a wake turn, the start of a turn, and the start of a sub-agent child MUST await it, and they MUST put a credential that it gives into the cache of the process. A wake turn MUST ask the host before the cache. A sync function MUST work as before.

#### Scenario: An async credential

- **GIVEN** a function of the host that gives the credential after 10 ms
- **WHEN** a wake item starts a turn
- **THEN** the turn runs, and a function that gives no credential leaves the thread waiting for a person

### Requirement: The host keeps a mandate for each thread

The thread MUST keep the nullable columns of a mandate of the host: the id, the expiry, the organization, and the subject. `setThreadMandate` MUST write them, and `readThreadMandate` MUST give them, or `null` when one of them is absent. The harness MUST NOT act on them.

#### Scenario: A set and a read

- **GIVEN** a thread with no mandate
- **WHEN** the host sets a mandate and reads it
- **THEN** the read gives `null` before the set, and the same mandate after it

### Requirement: A message id names one message on one thread

The turn of an open MUST take its id from the thread id and the message id, thus a resend on the same thread names the same turn. An open with the id of a message of a different thread, or with a different text, MUST give the refusal `message_id_in_use`, and it MUST change nothing.

#### Scenario: The same id on another thread

- **GIVEN** an open with the message id `m-1` on a thread
- **WHEN** the host opens with `m-1` on a different thread, or with a different text
- **THEN** the result is `message_id_in_use`

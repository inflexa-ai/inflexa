# thread-inbox Specification

## Purpose
The inbox of a thread holds each message and each notification for the agent of the thread, in order. A turn takes the items at its step boundaries, and an item on a free thread starts a turn.

## Requirements

### Requirement: Each thread has one durable inbox

The harness MUST keep one inbox for each thread. An item of the inbox MUST carry these fields: a unique id, a kind, a source, a wake flag, a priority, and a small payload. It can carry a reference to a large payload. A second item with the id of an existing item MUST make no row. An item MUST be `new`, `taken` with the turn and the step that took it, or `withdrawn`.

#### Scenario: A duplicate item makes no row

- **GIVEN** an inbox that holds the item `done:c1`
- **WHEN** a writer puts an item with the id `done:c1` again
- **THEN** the inbox holds one item with that id, and no turn starts for the second put

#### Scenario: An item carries its fields

- **WHEN** a writer puts an item with a kind, a source, a wake flag, a priority, and a payload
- **THEN** a read of the inbox gives the item with each of those fields and the state `new`

### Requirement: A user message is an item of the inbox

A message of a person to a thread MUST enter the thread as an item of the kind `user.message`. The item MUST carry the author and the sanitized text. A user message MUST wake the thread.

#### Scenario: A message to a free thread

- **GIVEN** a thread with no turn
- **WHEN** a person sends a message
- **THEN** the inbox holds one `user.message` item, and a turn starts that takes it

### Requirement: A running turn takes the new items at each step boundary

A turn MUST read the new items of its thread before each model request, and again after the last request of a series. Each item that the turn takes MUST become `taken` with the turn id and the step. A turn that finds a new item after its final text MUST send one more request. The turn MUST take the items in the order of their priority, then of their arrival.

#### Scenario: A message arrives during tool calls

- **GIVEN** a turn whose reply holds tool calls
- **WHEN** a person sends a message before the calls end
- **THEN** the next model request of the turn ends with the message, and the item is `taken` with that step

#### Scenario: A message arrives after the final text

- **GIVEN** a turn whose model gave a final text with no tool call
- **WHEN** a message is `new` when the turn reads its inbox after that text
- **THEN** the turn sends one more request that holds the message, and it answers in the same turn

#### Scenario: Items enter by priority

- **GIVEN** a `new` item of low priority and a later `new` item of high priority
- **WHEN** a turn takes its inbox
- **THEN** the request holds the high-priority item before the low-priority item

### Requirement: A thread is released only when its inbox is empty

The release of a thread by its turn MUST lock the row of the thread, then read the new items. It MUST release only when no new item exists. The claim of a thread by a new item MUST lock the same row first. Thus no item lands on a free thread with no turn, and no two turns run on one thread.

#### Scenario: An item arrives as the turn ends

- **GIVEN** a turn that ends, and a writer that puts an item at the same time
- **WHEN** the two operations run against the thread
- **THEN** the turn takes the item before it releases, or a new turn starts for the item
- **AND** no item stays `new` on a free thread

#### Scenario: Parallel writers lose no item

- **GIVEN** a running turn, 8 background calls that end, and 3 user messages, all at the same time
- **WHEN** the turn ends and the writers finish
- **THEN** each item reaches a model request one time, and no two turns of the thread overlap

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

### Requirement: The item that starts a turn gives the origin of the turn

The origin of the turn MUST come from the kind of the item that started it. A `user.message` item gives the origin `user`, and the turn opens with that message as its user message. Each other kind gives the origin `notification`, and the turn holds no user message.

#### Scenario: A message that a stop left behind starts a turn of the user

- **GIVEN** a free thread with a new `user.message` item with the wake flag
- **WHEN** the claim starts the turn
- **THEN** the turn has the origin `user`, and its first frame is the user `message-start` with the id of the item

### Requirement: A burst of items gives one wake turn

When items arrive close together on a free thread, the harness MUST start one turn that takes each of them. Items with the same coalesce key MUST merge into one item that carries their count. The harness MUST limit the wake turns of a thread for each hour. An item over the limit MUST stay `new` until a user turn takes it, and its claim MUST report `capped`.

#### Scenario: Twenty items give one turn

- **WHEN** 20 items with the wake flag arrive within one second on a free thread
- **THEN** one turn starts, and its first request holds the 20 items

#### Scenario: Two step failures merge

- **WHEN** two items with the coalesce key `run:r1:step-failed` arrive before a turn takes them
- **THEN** the request holds one item with the count 2

#### Scenario: The cap holds the rest

- **GIVEN** a thread that reached its cap of wake turns for the hour
- **WHEN** 5 more items with the wake flag arrive
- **THEN** no turn starts, the claims report `capped`, and the next user turn takes the 5 items

### Requirement: A wake reads the credential before it starts a turn

Before a claim starts a wake turn, it MUST read the credential of the thread from the host. With no credential, the claim MUST start no turn, the item MUST stay `new`, and the thread MUST report that it waits for a person. A later user turn takes the item.

An outage of the host is not an answer. When the host does not answer, the thread MUST NOT report that it waits for a person, and the item MUST keep its wake flag until a turn takes it. The wake MUST go on by itself after the outage. During the outage it MUST do no work, also when the process holds a credential of the thread.

#### Scenario: No credential, no turn

- **GIVEN** a host whose credential function gives nothing for the thread
- **WHEN** an item with the wake flag arrives on the free thread
- **THEN** no turn starts, the item stays `new`, and the list of the work shows the thread as waiting for a person

#### Scenario: The user comes back

- **GIVEN** an item that waits because the thread had no credential
- **WHEN** a person sends a message
- **THEN** the user turn takes the waiting item with the message

#### Scenario: An outage at the wake

- **GIVEN** a host whose credential function meets an outage
- **WHEN** an item with the wake flag arrives on the free thread, and the host answers later
- **THEN** the thread does not wait for a person, and the turn takes the item after the outage with no act of a person

#### Scenario: The host gives no credential after the outage

- **GIVEN** a wake that waits for the end of an outage
- **WHEN** the host answers that the thread has no credential
- **THEN** the turn makes no model request, the item stays `new`, and the thread waits for a person

### Requirement: A kind registry renders each item

Each kind of item MUST have one entry in a registry. The entry MUST give the model text of an item and the display descriptor of an item. The turn MUST render each item through the registry and MUST NOT branch on a kind. A notification MUST enter the conversation as a synthetic user message. Its envelope MUST say that it is a system notification and not a message of the user. The envelope MUST also ask for the way past a blocker: what the agent can do about it, or what the person can give.

#### Scenario: A new kind needs no change of the turn

- **GIVEN** a registry with a new kind added at runtime
- **WHEN** an item of that kind reaches a turn
- **THEN** the request holds the text that the entry gives, and the turn code did not change

#### Scenario: A notification carries its envelope

- **WHEN** an item of the kind `call.done` enters a request
- **THEN** the message is synthetic, and its text starts with the envelope

### Requirement: A signal reaches a turn in another process

A signal is a message to a thread, a stop of a background call, or a wake. A signal MUST reach the process of the turn or of the call within one second, also from a different process. A read after a reconnect, or a fallback read on a timer, MUST recover a signal that a listener lost.

#### Scenario: A message from another process steers the turn

- **GIVEN** a turn that runs in process A
- **WHEN** process B puts a user message for the thread
- **THEN** the turn in process A takes the message at its next boundary, within one second

#### Scenario: A lost signal is recovered

- **GIVEN** a listener whose connection was killed
- **WHEN** three signals arrive before it reconnects
- **THEN** the listener reads the three signals after the reconnect, in order

### Requirement: A returned or withdrawn item records its cause

An item that a stop returns to the inbox MUST keep the time of the return, thus a reader gives its state as `returned`. A withdrawn item MUST keep the cause of the withdraw: a stop, the host, a refused start, or a failed open. A resend of a withdrawn message MUST give the cause as its failure.

#### Scenario: A resend after a withdraw of the host

- **GIVEN** a queued message that the host withdrew
- **WHEN** the host opens the same message again
- **THEN** the result is `prepare_failed` with the cause that the host withdrew the message

# wait-tool Specification

## Purpose
The `wait` tool lets the chat agent wait for the next item of the inbox of its thread inside a turn, with a cap, and with no poll.

## Requirements

### Requirement: wait blocks the turn until a new item arrives

The chat agent MUST have the tool `wait({ timeoutSeconds })`. The tool MUST be `inline`, thus no message moves it to the background. The call MUST return when a new item lands in the inbox of the thread of the turn, or when the timeout ends. The tool MUST wake on the signal of the thread, thus a put from a different process ends the wait within one second.

#### Scenario: A put from a different process ends the wait

- **GIVEN** a turn whose `wait` call waits
- **WHEN** a different process puts an item into the inbox of the thread
- **THEN** the call returns within one second with the item in `arrived`

#### Scenario: The timeout ends the wait

- **GIVEN** a thread whose inbox gets no item
- **WHEN** a turn calls `wait` with a timeout of one second
- **THEN** the call returns after one second with `timedOut: true` and an empty `arrived`

#### Scenario: A user message ends the wait

- **GIVEN** a turn whose `wait` call waits
- **WHEN** a person sends a message to the thread
- **THEN** the call returns with the `user.message` item in `arrived`, and the call stays in the turn

### Requirement: The wait has a cap of the host

The timeout of `wait` MUST be at most the cap of the host, `WAIT_CAP_SECONDS`, which is 600 by default. A larger input MUST be cut to the cap.

#### Scenario: A long timeout is cut

- **GIVEN** a host with a cap of 2 seconds
- **WHEN** a turn calls `wait` with a timeout of 60 seconds and no item arrives
- **THEN** the call returns after 2 seconds with `timedOut: true`

### Requirement: wait leaves the items for the next step boundary

The result of `wait` MUST be `{ arrived: [{ kind, title }], timedOut }`. The title comes from the display of the kind. The tool MUST NOT take an item. The items stay `new`, and the turn takes them at its next step boundary, thus the model reads each item one time, as a message.

#### Scenario: The model reads the item as a message

- **GIVEN** a `wait` call that returns with one `agent.report` item
- **WHEN** the turn sends its next model request
- **THEN** the request holds the tool result of `wait` and then the item as a synthetic message, and the item is `taken` with that step

#### Scenario: An item before the call

- **GIVEN** a new item in the inbox of the thread before the `wait` call
- **WHEN** the turn calls `wait`
- **THEN** the call returns at once with that item in `arrived`

# wait-tool Specification

## Purpose
The `wait` tool lets the chat agent wait inside a turn for named work that runs: a run, an agent, or a background call. It has a cap, and it does not poll. The default is no wait: each work that the chat starts notifies the chat when it ends.

## Requirements

### Requirement: wait blocks the turn until the named work arrives

The chat agent MUST have the tool `wait({ for, timeoutSeconds })`. `for` MUST name at least one work: a run id, a run agent handle, an agent handle, or the short id of a background call. A run id MUST also name the run agent of the run. The tool MUST be `inline`, thus no message moves it to the background. The call MUST return when an item of the named work that wakes the thread lands in the inbox of the thread, when a person sends a message, or when the timeout ends. An item names the work by its `from`, `runId`, `agent`, `shortId`, or `callId`. An item that wakes nobody, for example `agent.progress`, and an item of other work MUST NOT end the wait. The tool MUST wake on the signal of the thread, thus a put from a different process ends the wait within one second.

#### Scenario: A put from a different process ends the wait

- **GIVEN** a turn whose `wait` call waits for the call `c-1`
- **WHEN** a different process puts the `call.done` item of `c-1` into the inbox of the thread
- **THEN** the call returns within one second with the item in `arrived`

#### Scenario: Other work and a progress note do not end the wait

- **GIVEN** a turn whose `wait` call waits for `planner-1`
- **WHEN** `planner-1` sends `progress`, and `analogy-1` reports
- **THEN** the call still waits, and the report of `planner-1` ends it with only that item in `arrived`

#### Scenario: A run id names its run agent

- **GIVEN** a turn whose `wait` call waits for the run `3f9a1c2e-…`
- **WHEN** `run-3f9a1c2e` reports
- **THEN** the call returns with the report in `arrived`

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

# Spec Delta

## MODIFIED Requirements

### Requirement: Each unanswered tool call gets a not-run result at each exit

At each exit of the loop, each tool call of the run with no result MUST get an error result. The result states that the turn ended before the call ran. The loop MUST NOT run the call, and it MUST NOT remove a message. The exits include a stop, an abort, a denial, the step cap, a reply cut at the output limit, and a throw. A promoted call is not an unanswered call. It keeps its placeholder result.

#### Scenario: A reply cut at the output limit leaves no unanswered call

- **GIVEN** a reply that the output limit cut, with a complete tool call that did not run
- **WHEN** the run ends
- **THEN** the call has a not-run result, and the next request of the conversation is valid

#### Scenario: A promoted call keeps its placeholder at the exit

- **GIVEN** a turn with a promoted call
- **WHEN** the turn ends
- **THEN** the call keeps its placeholder result, and no not-run result is added for it

### Requirement: Each tool call is reported with its own outcome and duration

The loop MUST emit a `tool-started` event and a `tool-finished` event for each tool call. The `tool-finished` event carries the outcome (`ok`, `error`, `denied`, or `backgrounded`), the time of the call itself, and the detail that the tool describes. A `backgrounded` outcome carries the id of the background call. A loop that runs inside a tool call MUST set the id of that call on the source of each event.

#### Scenario: Two parallel calls report their own durations

- **WHEN** one reply calls two tools that run for 1 s and 5 s
- **THEN** the two `tool-finished` events report about 1,000 ms and about 5,000 ms

#### Scenario: A promoted call reports its background id

- **WHEN** a user message promotes a running call
- **THEN** its `tool-finished` event carries the outcome `backgrounded` and the id of the background call

### Requirement: The calls of one reply that are not concurrent run one at a time, in order

The loop MUST run each call of a tool that does not declare `concurrent: true` alone. Such calls MUST run in the order of the reply. A call of a concurrent tool MUST NOT wait for another call. The order applies to one series of requests. A call of one run MUST NOT wait for a call of a different run, of a different session, or of a sub-agent. A promoted call leaves its place in the order when its placeholder returns. The next call of the reply then runs while the promoted work continues.

The wait for the turn of a call MUST be inside the durable step of the call. The duration of the call MUST NOT include the wait.

#### Scenario: Two edits of one file in one reply

- **GIVEN** a file that holds `alpha beta`
- **WHEN** one reply calls `edit_file` two times on the file, the first call replaces `alpha` and the second call replaces `beta`
- **THEN** the file holds both replacements
- **AND** each call gives `ok`

#### Scenario: Calls that are not concurrent do not overlap

- **WHEN** one reply calls a tool that is not concurrent two times, and each call runs for 100 ms
- **THEN** the second call starts after the first call ends
- **AND** each `tool-finished` event reports about 100 ms

#### Scenario: Concurrent calls overlap

- **WHEN** one reply calls a concurrent tool two times, and each call runs for 100 ms
- **THEN** the two calls run at the same time

#### Scenario: Two runs do not wait for each other

- **WHEN** two runs each call a tool that is not concurrent, at the same time
- **THEN** the two calls run at the same time

#### Scenario: A promoted call frees the order

- **GIVEN** a reply with two calls of a tool that is not concurrent
- **WHEN** a user message promotes the first call
- **THEN** the second call is promoted in the same step, and the next request holds the message

## ADDED Requirements

### Requirement: The loop takes the inbox of its turn at each step boundary

Inside a chat turn, the loop MUST read the inbox of the thread before each model request and after the last request of a series. Each new item MUST enter the request as a message, after the results of the tool calls. A series that ends with a final text and a new item MUST send one more request. The read MUST be a durable operation, thus a replay takes the same items.

#### Scenario: An item enters after the tool results

- **GIVEN** a reply with one tool call, and an item that arrived during the call
- **WHEN** the next request is prepared
- **THEN** the messages end with the tool result, then the item

#### Scenario: A replay takes the same items

- **GIVEN** a turn that took two items at a boundary and then crashed
- **WHEN** the turn recovers
- **THEN** the request holds the same two items, and an item that arrived during the crash waits for the next boundary

### Requirement: A model request is canceled and sent again before its first output part

A user message can arrive before the first output part of a model request. Then the loop MUST abort that request only. It MUST add the message and send the request again. The step of the model call MUST record one call. The abort MUST NOT reach the tools or the turn. After the first output part, the message MUST wait for the step boundary.

#### Scenario: A preempted request records one call

- **GIVEN** a model request with no output part yet
- **WHEN** a user message arrives
- **THEN** the provider gets two requests, the second one ends with the message, and the step records one model call

#### Scenario: A replay of a preempted step sends nothing

- **GIVEN** a step whose request was canceled and sent again
- **WHEN** the turn recovers and replays the step
- **THEN** the provider gets no request, and the transcript is the same

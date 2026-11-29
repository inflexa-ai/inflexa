# Spec Delta

## MODIFIED Requirements

### Requirement: A chat turn opens before it runs

The harness MUST give an open call that takes the session and `{ analysisId, threadId, userInput }`. It MUST open the thread, resolve the agent of the thread type, and put the message into the inbox of the thread. When the thread has no turn, it MUST claim the thread and start the turn workflow. The workflow stores the opening. The open MUST give one of these results:

- `prepare_failed`, `not_found`, or `agent_unresolved`
- `started`, with the turn id and the resolved agent
- `queued`, with the id of the turn that runs on the thread and the id of the item

A refusal MUST come back before the turn writes a row or a turn record. Thus a host can answer a refusal before it reads a stream.

The open MUST make an absent thread as a `conversation` thread of the analysis of the turn, with a title from the user input. Thus a host needs no other call to make a thread. The open MUST give `not_found` for a thread that a different analysis owns, live or archived. It MUST also give `not_found` for an archived thread of the same analysis. The open MUST NOT restore an archived thread. When the open cannot make or read the thread, the result MUST be `prepare_failed`.

#### Scenario: A thread of a different analysis is refused at the open

- **GIVEN** a thread that a different analysis owns
- **WHEN** a host opens a turn on it
- **THEN** the result is `not_found`, and the thread holds no row and no turn record of the turn

#### Scenario: An absent thread is made at the open

- **GIVEN** no thread with the id of the turn
- **WHEN** a host opens a turn on that id
- **THEN** the analysis of the turn owns a new `conversation` thread with that id, and its title comes from the user input

#### Scenario: An archived thread of a different analysis is refused at the open

- **GIVEN** an archived thread that a different analysis owns
- **WHEN** a host opens a turn on it
- **THEN** the result is `not_found`, and the thread holds no row and no turn record of the turn
- **AND** the thread stays archived, and a different analysis still owns it

#### Scenario: An archived thread of the same analysis is refused at the open

- **GIVEN** an archived thread of the analysis of the turn
- **WHEN** a host opens a turn on it
- **THEN** the result is `not_found`, and the thread holds no row and no turn record of the turn
- **AND** the thread stays archived

#### Scenario: A failed make of the thread fails the open

- **GIVEN** no thread with the id of the turn, and a store that fails the make of the thread
- **WHEN** a host opens a turn on that id
- **THEN** the result is `prepare_failed`, and no turn runs

#### Scenario: A message to a busy thread is queued

- **GIVEN** a thread with a turn that runs
- **WHEN** a host opens a turn on that thread
- **THEN** the result is `queued` with the id of the running turn, and the running turn takes the message at its next boundary

### Requirement: One turn runs on a thread at a time

The harness MUST run at most one turn on a thread at a time. A message for a thread with a running turn MUST go to that turn through the inbox, and the open MUST give `queued`. The claim and the release of a thread MUST lock the row of the thread. Thus no two turns run on one thread, and no message stays on a free thread without a turn.

#### Scenario: A second message during a turn

- **GIVEN** a thread with a turn that runs
- **WHEN** the host opens a second turn on that thread
- **THEN** the result is `queued`, no second turn runs, and the running turn takes the message

#### Scenario: A message at the release

- **GIVEN** a turn that releases its thread, and a message that arrives at the same time
- **WHEN** both complete
- **THEN** one turn holds the message: the turn that released, before its release, or a new turn

### Requirement: A turn stores its opening before the first model request

Before the first model request of a turn, the turn MUST write its opening in one transaction. The opening holds the turn-start marker, the user message when the turn has one, and each context record that the loop sent with it. The same transaction MUST add the turn record with the status `open`. When that write fails, the next write of the turn stores the opening first.

The turn MUST NOT write the opening before the run. It MUST give the loop the user message and its context records as `turnInput` (see the harness-agent-loop capability). The round sink gets them as one round, directly before the first request. Thus the stored thread holds each message in the order that the harness sent it.

A turn with the origin `notification` has no user message. Its opening holds the turn-start marker, the items that started it, and the context records.

A turn-start compaction comes before the opening. After a turn-start summary, the opening holds the user message and no context record, because the records after the marker restate the context. When the exchange gives no summary, the opening keeps its context records. A mid-turn compaction before the first request comes directly after the opening.

A turn that ends before the loop sent its user message MUST store no user message and no turn record. An abort or a throw during the turn-start compaction ends a turn at that point. The result then carries `opened: false`.

The row of the user message carries the author of the turn and the display projection of the user message. A context record has no display projection.

#### Scenario: The opening lands before the model answers

- **GIVEN** a provider that reads the stored rows of the thread at its first call
- **WHEN** a turn runs
- **THEN** the rows end with the user message and the context records of the turn, and the turn record is `open`

#### Scenario: The opening carries the author

- **GIVEN** a turn with an author
- **WHEN** the thread is read back
- **THEN** the row of the user message carries the author, and no context record carries it

#### Scenario: A turn-start compaction comes before the opening

- **GIVEN** a `conversation` thread whose last reply carries input tokens over the turn-start budget, and an exchange that gives a summary
- **WHEN** a turn runs
- **THEN** the thread holds the exchange, the summary marker and its records, and then the user message, in this order
- **AND** the turn record starts at the user message

#### Scenario: A mid-turn compaction request comes after the opening

- **GIVEN** a `report` thread whose last reply carries input tokens over the budget of the turn
- **WHEN** the turn sends its first model request
- **THEN** that request ends with the opening and then the compaction request, and the store holds the opening already

#### Scenario: A turn that ends in the turn-start compaction stores no opening

- **GIVEN** a turn whose signal aborts during the turn-start exchange
- **WHEN** the turn ends
- **THEN** the thread holds the exchange and no user message of the turn
- **AND** no turn record exists for the turn, and the result carries `opened: false`

#### Scenario: A wake turn opens with no user message

- **GIVEN** a `call.done` item that starts a turn on a free thread
- **WHEN** the turn stores its opening
- **THEN** the rows hold the turn-start marker with the origin `notification`, the item as a synthetic message, and no user row
- **AND** the turn record is `open`

### Requirement: A host stops a turn by its id

A host MUST be able to stop a turn by its id. The process that runs the turn MUST stop the turn through the abort path of the loop. Thus the turn closes as `aborted`, with the partial text and the interruption note. When no process of the host runs the turn, the stop MUST cancel the workflow and close the turn record as `aborted`. The stop MUST NOT stop a background call of the turn, and it MUST NOT cancel a promoted child. The items that the turn did not take stay `new`, and the thread is released.

#### Scenario: A stop during the reply

- **WHEN** a host stops a turn while its reply streams
- **THEN** the turn record is `aborted`, the thread holds the partial reply with the interruption note, and the stream ends with a `finish` frame

#### Scenario: A stop keeps the background calls

- **GIVEN** a turn with a promoted call
- **WHEN** a host stops the turn
- **THEN** the turn record is `aborted`, and the call continues until its own end

### Requirement: A turn reads the live credential of its host

The harness MUST get the credential of a turn from a function that the host gives, by the thread id and the turn id. The turn MUST ask before each model request. A sub-agent of the turn MUST ask for the credential of its root thread. A background call MUST ask for the credential of its thread. When the function gives no credential, the request MUST NOT run, and the turn MUST pause with the cause `credential` (see the `work-pause` capability). After the resume, each later call of the turn MUST use the credential that the resume put. The `auth` of the session of a turn or of a sub-agent MUST read the credential at each read, also through a copy of the session. Thus a session that a loop or a sub-agent body copied before the resume also reads the credential that the resume put.

#### Scenario: A recovered turn of a host with a fixed credential

- **GIVEN** a host whose function gives the same credential for each turn
- **WHEN** a turn of that host recovers after a restart
- **THEN** the turn continues, and it ends with one outcome

#### Scenario: A recovered turn with no credential

- **GIVEN** a turn that ran when its host stopped, and a host function that gives no credential after the restart
- **WHEN** the host starts again and DBOS recovers the turn
- **THEN** the turn makes no model call, it waits in `paused` with the cause `credential`, and its record stays `open`

#### Scenario: A resume gives the credential

- **GIVEN** a turn that waits in `paused` with the cause `credential`
- **WHEN** a host resumes the turn with a session that holds a credential
- **THEN** the turn sends its model request with that credential, and it ends with one outcome

#### Scenario: A resume gives the credential to a recovered sub-agent

- **GIVEN** a sub-agent of a turn that recovered with no credential, and that waits in `paused` with the cause `credential`
- **WHEN** a host resumes the turn with a session that holds a credential
- **THEN** the sub-agent sends its model request with that credential, and the turn ends with one outcome

#### Scenario: A resume replaces an expired credential

- **GIVEN** a turn whose request headers hook refuses the expired credential of the turn, and that waits in `paused` with the cause `credential`
- **WHEN** a host resumes the turn with a session that holds a new credential
- **THEN** the next model request of the turn uses the new credential

#### Scenario: A background call after its turn reads the credential of the thread

- **GIVEN** a promoted sub-agent whose turn ended, and a host function that gives a credential for the thread
- **WHEN** the sub-agent sends its next model request
- **THEN** the request carries that credential

## ADDED Requirements

### Requirement: A turn stores each later user message as a row of the turn

A turn can take a user message after its opening. The turn MUST store that message as a user row, in the round of the request that holds it. The row MUST carry the author and the display projection of the message. It MUST NOT carry the turn-start marker. The stream of the turn MUST carry a `message-start` for it before the frames of that request.

#### Scenario: A mid-turn message is one row of the turn

- **GIVEN** a turn that took a second user message at a step boundary
- **WHEN** the thread is read back
- **THEN** the turn holds two user rows, and only the first one carries the turn-start marker

### Requirement: A turn has an origin

Each turn MUST carry its origin: `user` for a turn that a user message opened, or `notification` for a turn that an item started. The turn record and the turn-start marker MUST hold the origin. The frames of the turn MUST carry it.

#### Scenario: A wake turn reports its origin

- **WHEN** a `call.done` item starts a turn
- **THEN** the turn record and the first frame of the turn carry the origin `notification`

### Requirement: A message before the first token enters the same request

A user message can arrive before the first output part of a model request. Then the turn MUST cancel that request and send it again with the message. The step of the model call MUST record one call. When the message arrives after the first output part, it MUST wait for the step boundary.

#### Scenario: A message before the first token

- **GIVEN** a turn whose model request gave no output part
- **WHEN** a person sends a message
- **THEN** the provider gets a second request that ends with the message, the step records one model call, and the turn gets no abort

#### Scenario: A message after the first token

- **GIVEN** a turn whose model streams a text
- **WHEN** a person sends a message
- **THEN** the text completes, the message enters the next request, and the same turn answers it

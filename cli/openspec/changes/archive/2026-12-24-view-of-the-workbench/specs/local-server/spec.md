# local-server Specification

## MODIFIED Requirements

### Requirement: A message gets a 202 answer and no stream

`POST {T}/chat` with `{messageId, message}` MUST give the message to the chat turns of the harness. The client makes the message id. The answer MUST be 202 with `{messageId, turnId, disposition}`, and it MUST carry no frame. The disposition is `started` when the message opened a turn. It is `queued` when the message went into the inbox of the turn that runs.

The harness makes the id of a turn. The server MUST register a turn that the message opened, and a stop of the server MUST also wait for a turn that still opens. A second send with the same message id MUST give the answer of the first send.

The body MAY hold `references`, the objects that the person attached to the message, in the form of the `TurnReferencesSchema` of the harness. The server MUST give them to the turn. When one attached reference is not correct, the server MUST refuse the message. It MUST ignore a reference of a kind that the harness does not know, because an app can be newer than its server. A `view` MUST NOT refuse the message.

A client MUST NOT create a thread through `POST {T}/chat`. The thread MUST already exist and belong to `analysisId`, and when `threadType` is `conversation` it MUST match the canonical conversation thread resolved by `GET {A}/conversation`.

A refusal MUST be a JSON error:

- 404 for an absent thread, a non-canonical conversation thread, a thread of a different analysis, or an archived thread
- 400 `validation_error` for a reference that the schema or the harness refuses, with the reason
- 409 `conflict` for a message id that names a different message, or that comes again with different references
- 500 for a turn that cannot prepare or has no agent

At the end of each turn that a message opened, the server MUST record the summary of the turn. It MUST also start the flush of the package adds that the turn queued. A client that disconnects MUST NOT stop a turn.

#### Scenario: An absent thread id is refused

- **GIVEN** a thread id that no thread of the analysis has
- **WHEN** a client sends `POST {T}/chat` with that id
- **THEN** the server gives 404 `not_found`, and no thread is created

#### Scenario: A message on an archived thread is refused

- **GIVEN** an archived thread of the analysis
- **WHEN** a client sends `POST {T}/chat` to it
- **THEN** the server gives 404, it starts no turn, and the thread stays archived

#### Scenario: A message during a turn

- **GIVEN** a turn that runs on a thread
- **WHEN** a client sends a message to the same thread
- **THEN** the answer is 202 `queued` with the id of the turn that runs, and the server starts no turn

#### Scenario: A message with a quote of a report

- **GIVEN** a message with one `quote` reference that names a report, a block, and the selected text
- **WHEN** a client sends it to `POST {T}/chat`
- **THEN** the turn of the harness gets the reference with the message

#### Scenario: A reference that is not correct

- **GIVEN** a message with a reference that has no kind, or with a path that holds a credential
- **WHEN** a client sends it to `POST {T}/chat`
- **THEN** the server gives 400 `validation_error`, and no turn starts

#### Scenario: A reference of a newer app

- **GIVEN** a message with a reference of an unknown kind, and with a view that the server cannot read
- **WHEN** a client sends it to `POST {T}/chat`
- **THEN** the answer is 202, and the turn gets the other references

#### Scenario: A send again with the same message id

- **GIVEN** a message that gave `started`
- **WHEN** the client sends it again with the same message id
- **THEN** the answer is the same, and the thread holds one message

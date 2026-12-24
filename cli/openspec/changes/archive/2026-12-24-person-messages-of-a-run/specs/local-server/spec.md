## ADDED Requirements

### Requirement: A run gives the messages of persons to it

The run of `GET {A}/run/:runId` MUST carry `personMessages`, one entry `{ messageId, userId, at }` for each message of a person that reached the run agent, in the order of `at`, at most the newest 500. `at` is an ISO 8601 time. The entry MUST NOT carry the text of the message. A run with no such message MUST give an empty list. When the read of the messages fails, the route MUST answer `internal_error`.

#### Scenario: A person guided the run

- **GIVEN** a run that got one message of a person at 14:05
- **WHEN** a client reads `GET {A}/run/:runId`
- **THEN** `personMessages` holds one entry with the id of the message, the id of the person, and the time
- **AND** the body holds no text of the message

#### Scenario: The read of the messages fails

- **WHEN** the run and its steps read, and the read of the messages of persons fails
- **THEN** the route answers 500 `internal_error`

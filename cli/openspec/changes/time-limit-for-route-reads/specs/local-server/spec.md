## ADDED Requirements

### Requirement: A read of a route has a time limit

The server MUST give each Postgres read of a route a time limit of 30 s. A read that passes the limit MUST fail as each other failed read of that route, and the log MUST name the read. This includes a read that a route makes before a write, and each read of the event stream of a run, but not the length of that stream. The limit MUST NOT apply to a write, to a chat turn, or to a workflow.

#### Scenario: A read passes the limit

- **GIVEN** a list of runs whose read does not end
- **WHEN** a client asks for the list
- **THEN** the answer is `internal_error` after the limit, and the connection is free for the next request

#### Scenario: A write has no limit

- **WHEN** a client retracts a turn, or deletes an analysis
- **THEN** the write uses the handle with no time limit

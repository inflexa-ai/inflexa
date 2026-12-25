## MODIFIED Requirements

### Requirement: A connection with an unknown state leaves the pool

When the `ROLLBACK` of a transaction fails, `withTransaction` MUST destroy the connection. `initCortexState` MUST destroy its connection when a statement fails. The listener for the signals MUST destroy its connection when it closes. The next caller of the pool SHALL NOT get a connection that still runs a statement, that is in an open transaction, or that holds a lock of a session.

#### Scenario: A transaction passes the limit of the client

- **GIVEN** an app pool with one connection, and a statement of a transaction that runs for longer than the limit of the client
- **WHEN** the transaction fails, and its `ROLLBACK` gets no answer in the limit
- **THEN** the next caller of the pool gets a new connection, and its statement completes

## ADDED Requirements

### Requirement: The state schema holds no corpus of guidance documents

The state migrations MUST leave no table `cortex_regulatory_chunks`, in a new database and in one that an earlier release filled.

#### Scenario: A database holds rows of the corpus

- **GIVEN** a database of an earlier release with rows in `cortex_regulatory_chunks`
- **WHEN** the state migrations run
- **THEN** the table and its indexes are gone, and the tables of the analyses keep their rows

#### Scenario: A new database

- **WHEN** the state migrations run in an empty database
- **THEN** no table `cortex_regulatory_chunks` exists

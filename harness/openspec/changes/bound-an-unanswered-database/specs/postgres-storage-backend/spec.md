## ADDED Requirements

### Requirement: A database that gives no answer fails the caller

`createPool` SHALL make the app pool find a lost peer with TCP keepalive, with a first probe after a bounded time that the harness states. The app pool SHALL also stop the wait for each statement on the side of the client after `APP_POOL_QUERY_TIMEOUT_MS`, because a limit of the database does not apply when the database gives no answer. The migrations of the state SHALL have no such limit, but the limit of the pool SHALL apply to a rollback and to the unlock of the migrator.

#### Scenario: A statement that gets no answer

- **GIVEN** a server that completes the start of the session, and then answers no statement
- **WHEN** a caller sends a statement through the app pool
- **THEN** the statement fails after `APP_POOL_QUERY_TIMEOUT_MS`
- **AND** its connection leaves the pool

#### Scenario: A replica waits for the migration of another one

- **GIVEN** a pool with a limit for its statements, and another replica that holds the lock of the migrator for longer than the limit
- **WHEN** `initCortexState(pool)` runs
- **THEN** it waits for the lock, and it applies the migrations

#### Scenario: A connection is lost

- **WHEN** a connection of the app pool is lost, in use or idle
- **THEN** a statement that waits on it fails, the connection leaves the pool, and the process goes on

#### Scenario: A migration recovers from a failed statement

- **GIVEN** a migration that goes on after its optional index failed
- **WHEN** a later migration runs for longer than the limit of the pool
- **THEN** the later migration completes

### Requirement: A connection with an unknown state leaves the pool

When the `ROLLBACK` of a transaction fails, `withTransaction` MUST destroy the connection. The refresh of the regulatory corpus MUST destroy its connection when the lock or the unlock fails, and `initCortexState` when a statement fails. The listener for the signals MUST destroy its connection when it closes. The next caller of the pool SHALL NOT get a connection that still runs a statement, that is in an open transaction, or that holds a lock of a session.

#### Scenario: A transaction passes the limit of the client

- **GIVEN** an app pool with one connection, and a statement of a transaction that runs for longer than the limit of the client
- **WHEN** the transaction fails, and its `ROLLBACK` gets no answer in the limit
- **THEN** the next caller of the pool gets a new connection, and its statement completes

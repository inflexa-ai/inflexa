## MODIFIED Requirements

### Requirement: Production PRAGMAs on connection
The system SHALL execute the following PRAGMAs in order on every new connection. A connection that it refuses for its schema version SHALL get only the first one.

1. `PRAGMA busy_timeout = 60000` — wait up to 60 seconds instead of returning SQLITE_BUSY, because the cleanup of the server (`prov-log`) holds the write lock for 4 to 10 ms for each MB of the database
2. `PRAGMA journal_mode = WAL` — enable write-ahead logging for concurrent reads during writes
3. `PRAGMA synchronous = NORMAL` — reduce fsyncs while remaining safe under WAL
4. `PRAGMA checkpoint_fullfsync = ON` — on macOS, keep the order of a checkpoint: the pages of the old WAL come to the disk before a restarted WAL. Else a commit that was on the disk can go away. The default differs between the builds of SQLite, and each other platform ignores it. It does not say that a commit is on the disk
5. `PRAGMA cache_size = -64000` — use ~64MB of page cache
6. `PRAGMA foreign_keys = ON` — enforce foreign key constraints

A write or a transaction that takes more than 10 seconds SHALL give one WARN in the log of the CLI, also when it fails. The WARN SHALL have the name and the time of the write, and it SHALL say who can hold the write lock. A write in a transaction SHALL give no line of its own.

The read of the schema version comes after `busy_timeout` and before `journal_mode`, because `journal_mode` writes to a database in a different mode.

#### Scenario: PRAGMAs applied on fresh connection
- **WHEN** a new database connection is opened, and its schema version is supported
- **THEN** all six PRAGMAs are applied before any migration or application query runs

#### Scenario: A long wait for the write lock
- **WHEN** another process holds the write lock for 12 seconds, and a transaction with two writes starts
- **THEN** the transaction is a success, and the log of the CLI has one WARN with its name and its time

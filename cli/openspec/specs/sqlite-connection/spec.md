# sqlite-connection Specification

## Purpose
The connection of the CLI to its SQLite database. The `db()` function opens the connection at the first call, applies the production PRAGMAs, runs the pending migrations, and keeps the connection for the process. A failure comes back as a `DbError` on the `Result` channel.

## Requirements

### Requirement: Lazy singleton database connection
The system SHALL open a SQLite database connection lazily on first access and reuse the same connection for all subsequent calls within the process. The `db()` function SHALL return `Result<Database, DbError>` instead of `Database`. On successful initialization, the `Database` instance SHALL be cached so subsequent calls return `ok(cachedDb)` without re-initialization, while the schema version is supported. On failure, the error SHALL NOT be cached — subsequent calls SHALL retry initialization.

#### Scenario: First access creates the database
- **WHEN** `db()` is called for the first time and the database opens successfully
- **THEN** the system returns `ok(database)` with a usable connection and caches the instance

#### Scenario: Subsequent access reuses connection
- **WHEN** `db()` is called after a successful initialization, and the schema version is supported
- **THEN** the system returns `ok(cachedDatabase)` without opening a new connection

#### Scenario: Connection failure
- **WHEN** `db()` is called and the database cannot be opened (e.g., invalid path, permission denied)
- **THEN** the system returns `err({ type: "connection_failed", cause })` and does NOT cache the failure

#### Scenario: Retry after failure
- **WHEN** `db()` previously returned an error and is called again after the underlying issue is resolved
- **THEN** the system retries initialization and returns `ok(database)` on success

### Requirement: Database path configuration
The system MUST use `agent.db` in the data root as the database path. `src/lib/env.ts` resolves the data root one time, at import, from these sources, in this order:

1. The `INFLEXA_DATA_DIR` variable.
2. The `dataDir` key of the config file.
3. `inflexa` under the data home of the platform. The data home is `XDG_DATA_HOME`, or `LOCALAPPDATA` on Windows. When that variable is not set, the data home is `~/.local/share`, or `~/AppData/Local` on Windows.

The value of `INFLEXA_DATA_DIR` and of `dataDir` is the data root itself, not a base directory. The system MUST ignore an empty value. A leading `~` is the home directory. The first value that is not empty decides. If that value is not an absolute path, each command MUST stop with an error that names the variable or the key, and MUST NOT use the next source. On Windows, each command MUST stop with an error when a value names a custom root, because the Postgres data of Windows is in a named volume and not in the data root. No variable overrides the database path alone. The system MUST make the parent directory if it does not exist.

#### Scenario: Default path
- **WHEN** `XDG_DATA_HOME`, `INFLEXA_DATA_DIR`, and `dataDir` are not set on Linux or macOS
- **THEN** the system opens the database at `~/.local/share/inflexa/agent.db`

#### Scenario: Data directory from the environment
- **WHEN** `XDG_DATA_HOME` is set to `/tmp/data`
- **THEN** the system opens the database at `/tmp/data/inflexa/agent.db`

#### Scenario: Data root from the variable
- **WHEN** `INFLEXA_DATA_DIR` is set to `/scratch/u/inflexa`, and the config file sets `dataDir` to `/data/u/inflexa`
- **THEN** the system opens the database at `/scratch/u/inflexa/agent.db`

#### Scenario: Data root from the config file
- **WHEN** `INFLEXA_DATA_DIR` is not set, and the config file sets `dataDir` to `/data/u/inflexa`
- **THEN** the system opens the database at `/data/u/inflexa/agent.db`

#### Scenario: A relative data root stops each command
- **WHEN** `INFLEXA_DATA_DIR` is set to `scratch/inflexa`
- **THEN** each command exits with status 1, and the error names `INFLEXA_DATA_DIR`

#### Scenario: Parent directory creation
- **WHEN** the database path's parent directory does not exist
- **THEN** the system creates the parent directory before opening the database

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

### Requirement: Migrations run on connection setup
The system SHALL run pending migrations after PRAGMAs are applied and before the connection is returned for use.

#### Scenario: Migrations run before first query
- **WHEN** the database connection is established for the first time
- **THEN** all pending migrations are applied before any application query can execute

### Requirement: The connection refuses a newer database and writes nothing

`db()` MUST compare the schema version with the newest migration before it writes to the database, thus before `PRAGMA journal_mode = WAL`. When the version is above the newest migration, at the open or after the wait for the migration lock, `db()` MUST give `schema_too_new`, MUST close the connection, and MUST NOT cache it. The bytes of the database file and of a WAL that a crash left MUST stay the same, also after the close and after the exit of the process. A failure of that close MUST NOT replace the error. Each other failure of the open MUST close the connection in the same way.

#### Scenario: A newer database with a WAL of a crash

- **GIVEN** a database above the newest migration, whose last commits are only in its `-wal` file
- **WHEN** `db()` is called
- **THEN** it gives `schema_too_new`, and the bytes of the database file and of the `-wal` file do not change

#### Scenario: A newer database in a different journal mode

- **GIVEN** a database above the newest migration, in the journal mode `DELETE` with no journal of a crash
- **WHEN** `db()` is called
- **THEN** it gives `schema_too_new`, and the bytes of the database file do not change

#### Scenario: A refusal after the wait for the lock

- **GIVEN** a process that waits in `db()` for the lock `db-migrate`
- **WHEN** a newer CLI migrates the database above the newest version of that process and crashes, and the lock is released
- **THEN** `db()` gives `schema_too_new`, and the bytes of the database file and of the `-wal` file do not change after the exit of the process

#### Scenario: The read of the schema version fails

- **GIVEN** a database with a WAL of a crash, whose table `_migrations` has no column `version`
- **WHEN** `db()` is called
- **THEN** it gives `connection_failed`, and the bytes of the database file and of the `-wal` file do not change after the exit of the process

### Requirement: An open connection refuses a database that a newer CLI migrated

Each call of `db()` on a cached connection MUST read the schema version, and MUST give `schema_too_new` when it is above the newest migration. Thus each later read, write, and transaction of the process is refused.

#### Scenario: A newer CLI migrates under an open connection

- **GIVEN** a process with an open connection
- **WHEN** a newer CLI records a version above the newest migration of that process
- **THEN** the next read, the next write, and the next transaction each give `schema_too_new`, and no row is written

### Requirement: A transaction waits for the write lock

`withTransaction` MUST take the write lock at its start, thus its read of the schema version runs under that lock. While a second connection holds the lock, the transaction MUST wait, at most the busy timeout.

#### Scenario: Two processes write

- **GIVEN** a second process that holds the write lock for less than the busy timeout
- **WHEN** this process starts a transaction that writes
- **THEN** the transaction waits, and its writes commit

### Requirement: A data route shows the refusal

While the database is at a version above the newest migration, each `/api/v1` route group that reads the database MUST give a 500 `internal_error` whose message is the message of the refusal, before the route does work. The routes of the server state, the stop, the restart, the updates, the license, and the setup MUST still answer. The response to a request with no credential MUST NOT hold the path of the database.

#### Scenario: A request meets a database of a newer CLI

- **GIVEN** a server with an open connection, and a newer CLI that migrated the database
- **WHEN** a client lists the projects, reads the store, or starts a transfer
- **THEN** the response is a 500 whose message names the two versions and `inflexa upgrade`, and `GET /api/v1/server` gives 200

#### Scenario: A request with no credential meets a database of a newer CLI

- **GIVEN** the same server
- **WHEN** a client with no credential lists the projects
- **THEN** the response is a 401, with no path and no version

### Requirement: A command that opens the database in its own process shows the refusal

A `store`, `sandbox`, or `setup` command that uses the database with no server MUST test it before its work. `setup` MUST validate its answers first, because the open migrates an older database. On `schema_too_new` it MUST print the message and exit with status 1. On each other failure of the open it MUST go on, because the machine stays usable with a damaged database.

#### Scenario: A store command meets a database of a newer CLI

- **GIVEN** a database above the newest migration
- **WHEN** the person runs `inflexa store ls`
- **THEN** the command exits with status 1, its stderr names the two versions and `inflexa upgrade`, and the bytes of the database do not change

#### Scenario: A setup with an answer that is not valid

- **GIVEN** a database below the newest migration
- **WHEN** the person runs `inflexa setup` with an answer that is not valid
- **THEN** the command exits with status 1, and the bytes of the database do not change

### Requirement: A flush of the commits outlives a loss of power
The system SHALL give a flush whose success says that each commit that went to the WAL before it, also one of another process, is on the disk and outlives a loss of power. It MUST write the WAL file to the disk, because `synchronous = NORMAL` leaves the last commits in the cache of the system. On macOS it MUST empty the cache of the drive with `F_FULLFSYNC`: the SQLite of Apple gives only a barrier, also with `synchronous = FULL` and `fullfsync = ON`. A flush MUST be a success only when this strongest flush of the platform was good. On macOS the volume MUST also take an `F_BARRIERFSYNC`, because SQLite trusts that barrier when a later checkpoint moves the commits out of the WAL. A volume that refuses one of the two, and a database that has no WAL, each give a `mutation_failed`: a weaker flush MUST NOT take its place. The commits stay in the database. The system MUST load the C library for `F_FULLFSYNC` from its absolute system path, because a name with no folder loads a file of the working folder first. One limit stays: after a real write error of a drive on Linux, a second `fsync` can be a false success.

#### Scenario: A flush of the last commits
- **WHEN** the caller flushes the commits, and the WAL file does not open for a write
- **THEN** the flush gives `mutation_failed`, and it is a success when the file opens again

#### Scenario: A database with no WAL
- **WHEN** SQLite cannot use a WAL on the file system of the database, also with an old WAL file in the folder
- **THEN** the flush gives `mutation_failed` with the journal mode

#### Scenario: A refused full flush
- **WHEN** a file on macOS takes an `fsync` and refuses an `F_FULLFSYNC`
- **THEN** the flush gives an error

#### Scenario: A volume with no order of the writes
- **WHEN** a volume on macOS takes an `F_FULLFSYNC` and refuses an `F_BARRIERFSYNC`
- **THEN** the flush gives an error

#### Scenario: A library with the same name
- **WHEN** the working folder has a file with the name of the C library
- **THEN** the flush does not load it

#### Scenario: A database file that is a link
- **WHEN** the database file is a link to a file in another folder
- **THEN** the flush writes the WAL file beside the target of the link

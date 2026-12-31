# Spec Delta

## MODIFIED Requirements

### Requirement: Production PRAGMAs on connection
The system SHALL execute the following PRAGMAs in order on every new connection. A connection that it refuses for its schema version SHALL get only the first one.

1. `PRAGMA busy_timeout = 5000` — wait up to 5 seconds instead of returning SQLITE_BUSY
2. `PRAGMA journal_mode = WAL` — enable write-ahead logging for concurrent reads during writes
3. `PRAGMA synchronous = NORMAL` — reduce fsyncs while remaining safe under WAL
4. `PRAGMA checkpoint_fullfsync = ON` — on macOS, keep the order of a checkpoint: the pages of the old WAL come to the disk before a restarted WAL. Else a commit that was on the disk can go away. The default differs between the builds of SQLite, and each other platform ignores it. It does not say that a commit is on the disk
5. `PRAGMA cache_size = -64000` — use ~64MB of page cache
6. `PRAGMA foreign_keys = ON` — enforce foreign key constraints

The read of the schema version comes after `busy_timeout` and before `journal_mode`, because `journal_mode` writes to a database in a different mode.

#### Scenario: PRAGMAs applied on fresh connection
- **WHEN** a new database connection is opened, and its schema version is supported
- **THEN** all six PRAGMAs are applied before any migration or application query runs

## ADDED Requirements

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

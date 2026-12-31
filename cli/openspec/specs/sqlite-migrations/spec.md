# sqlite-migrations Specification

## Purpose
The versioned migration runner of the SQLite databases of the CLI. The runner applies each pending migration in version order, in one transaction, and records the version in the `_migrations` table. A failed migration comes back as a `migration_failed` error.

## Requirements

### Requirement: Migration tracking table
The system SHALL maintain a `_migrations` table to track which migrations have been applied:

```sql
CREATE TABLE IF NOT EXISTS _migrations (
  version INTEGER PRIMARY KEY,
  applied_at INTEGER NOT NULL
);
```

#### Scenario: Tracking table created on first run
- **WHEN** the migration runner executes against a fresh database
- **THEN** the `_migrations` table is created before any migrations are applied

#### Scenario: Tracking table already exists
- **WHEN** the migration runner executes against a database that already has the `_migrations` table
- **THEN** no error occurs and existing records are preserved

### Requirement: Ordered versioned migrations
Migrations SHALL be defined as an ordered array of `{ version: number, up: string }` objects. The `version` field MUST be a positive integer. Versions MUST be strictly ascending in the array.

#### Scenario: Migrations applied in order
- **WHEN** the database has no applied migrations and the array contains versions 1, 2, 3
- **THEN** migrations 1, 2, and 3 are applied in that order

#### Scenario: Only pending migrations applied
- **WHEN** the database has already applied version 1 and the array contains versions 1, 2, 3
- **THEN** only migrations 2 and 3 are applied

#### Scenario: Already up to date
- **WHEN** the database has applied all versions in the array and no later version
- **THEN** no migrations are applied and no error occurs

### Requirement: Transactional migration execution
Each migration SHALL be applied within a transaction. The version SHALL be recorded in `_migrations` with the current timestamp (milliseconds since epoch) after the migration SQL succeeds.

#### Scenario: Successful migration
- **WHEN** a migration's SQL executes without error
- **THEN** the version is recorded in `_migrations` with `applied_at` set to the current time

#### Scenario: Failed migration
- **WHEN** a migration's SQL causes an error
- **THEN** the transaction is rolled back and the version is NOT recorded in `_migrations`

### Requirement: Reusable migration runner
The migration runner function SHALL accept a `Database` instance and a migrations array, making it reusable across multiple databases (primary, queue, etc.). The function SHALL return `Result<void, DbError>` instead of `void`. On failure, the error SHALL include `{ type: "migration_failed", cause }`.

#### Scenario: Runner succeeds
- **WHEN** `runMigrations(db, migrations)` is called and all migrations apply successfully
- **THEN** it returns `ok(undefined)`

#### Scenario: Runner fails on migration SQL
- **WHEN** `runMigrations(db, migrations)` is called and a migration's SQL causes an error
- **THEN** it returns `err({ type: "migration_failed", cause })` with the original error as `cause`

#### Scenario: Runner used for primary database
- **WHEN** `runMigrations(db, primaryMigrations)` is called
- **THEN** it applies pending migrations from `primaryMigrations` to `db` and returns `ok(undefined)`

### Requirement: Migration 14 keeps a copy of the database

When the applied version is from 1 to 13, the runner MUST copy the database under the lock `db-migrate`, before migration 14. When the lock file names this process, it MUST first delete each `{data root}/agent.db.pre-14.{UUIDv7}.partial` and log each one at `warn` with its path and size. When the lock failed open, it MUST delete no such file. It MUST write `VACUUM INTO ?` with the bound path `{data root}/agent.db.pre-14.{UUIDv7}.partial`, then read `MAX(version)` from the partial file. Below 14, it MUST rename the file to `{data root}/agent.db.pre-14`. Else it MUST remove the partial file and keep the existing `agent.db.pre-14`. A database at version 0 MUST get no copy.

#### Scenario: The copy is the rollback

- **GIVEN** a database at version 13
- **WHEN** the runner applies migration 14
- **THEN** `agent.db.pre-14` exists at version 13, no `.partial` file exists, and the database is at version 14

#### Scenario: A stale copy is replaced

- **GIVEN** a database at version 13, and an `agent.db.pre-14` of an earlier attempt
- **WHEN** the runner applies migration 14
- **THEN** `agent.db.pre-14` holds the database as it was at this start

#### Scenario: A partial file of a crash is deleted

- **GIVEN** a database at version 13, and the file `agent.db.pre-14.{UUIDv7}.partial` of a copy that a kill stopped
- **WHEN** the runner applies migration 14
- **THEN** that file is gone, the log names it at the level `warn`, and `agent.db.pre-14` exists at version 13

#### Scenario: A lock that failed open deletes no partial file

- **GIVEN** a database at version 13, a lock folder that the runner cannot write, and a partial file of another process
- **WHEN** the runner applies migration 14
- **THEN** the partial file of the other process stays

#### Scenario: A copy at version 14 is not kept

- **GIVEN** an `agent.db.pre-14` at version 13, and a process whose lock failed open and whose copy reads version 14 from its partial file
- **WHEN** the runner of that process copies the database
- **THEN** it removes its partial file, and `agent.db.pre-14` stays at version 13

#### Scenario: A new database gets no copy

- **GIVEN** an empty database file
- **WHEN** the runner applies each migration
- **THEN** no `agent.db.pre-14` exists

### Requirement: A failed copy refuses the migration

When the copy before migration 14 fails, also with `SQLITE_FULL`, the runner MUST remove the partial file, MUST give `migration_failed` with a message that names the reason and the free space that the copy needs (the size of `agent.db` plus `agent.db-wal`), and MUST apply no migration. A full disk MUST refuse the migration, never only warn. The runner MUST sync the content of the copy before the copy gets its name, because `VACUUM INTO` of an old SQLite does not. A failed sync of the folder after the rename of the copy MUST give `migration_failed` with a message that names the written copy, the folder, and the reason, and MUST apply no migration. The sync of the folder obeys the rule of `prov-signing` for macOS (see "The first write of the key is atomic and durable"). On Windows the runner MUST NOT sync the folder, because a folder handle there refuses the sync.

#### Scenario: A failed copy refuses the migration

- **GIVEN** a database at version 13, and a copy that fails with `SQLITE_FULL`
- **WHEN** the runner starts
- **THEN** it gives `migration_failed` with a message that names the size of `agent.db`, no `.partial` file exists, and the database stays at version 13

#### Scenario: A failed sync of the content refuses the migration

- **GIVEN** a database at version 13, and a copy whose content does not sync
- **WHEN** the runner starts
- **THEN** it gives `migration_failed` with a message that names the reason, the copy gets no name, no `.partial` file exists, and the database stays at version 13

#### Scenario: A failed sync of the folder refuses the migration

- **GIVEN** a database at version 13, and a folder that does not open for its sync after the rename of the copy
- **WHEN** the runner starts
- **THEN** it gives `migration_failed` with a message that names the written copy, the folder, and the reason, `agent.db.pre-14` stays at version 13, and the database stays at version 13

#### Scenario: Windows does not sync the folder

- **GIVEN** a database at version 13 on Windows
- **WHEN** the runner copies the database
- **THEN** it does not sync the folder, and it applies migration 14

### Requirement: A migration can run a code step in its transaction

A migration MUST be `{ version: number; up: string; run?: (db: Database) => void }`. The runner MUST call `run` after the SQL of `up`, in the same transaction, before it records the version. A throw of `run` MUST roll back the SQL of `up` and record no version. `run` MUST use only its `db` argument.

#### Scenario: A failed code step rolls back the SQL

- **GIVEN** a migration whose `up` adds a column and whose `run` throws
- **WHEN** the runner applies it
- **THEN** the column does not exist, the version is not in `_migrations`, and the runner gives `migration_failed`

### Requirement: Two processes apply a migration once

When a migration is pending, the runner MUST hold the instance lock `db-migrate` while it reads the version again, copies the database, and applies the migrations, and MUST release it after, also after a failure. It MUST try the lock each 100 ms for at most 20 s, then give `migration_failed` with a message that names the pid of the holder and tells the person to start again after that process ends. The 20 s MUST stay below the 30 s that a client waits for the start of a server. With no pending migration, it MUST take no lock. Inside `BEGIN IMMEDIATE` of each migration, it MUST read the version again and skip an applied version.

#### Scenario: A second process waits and skips an applied migration

- **GIVEN** two processes that read version 13 at their start
- **WHEN** the first holds `db-migrate` and applies migration 14
- **THEN** the second waits for the lock, finds version 14 under it, writes no copy, applies nothing, and gives `ok`

#### Scenario: A current database takes no lock

- **GIVEN** a database at the last version, and a live process that holds `db-migrate`
- **WHEN** the runner starts
- **THEN** it gives `ok` at once

#### Scenario: A held lock times out

- **GIVEN** a live process that holds `db-migrate` for more than 20 s, and a database at version 13
- **WHEN** the runner starts
- **THEN** it gives `migration_failed` after 20 s with a message that names the pid of the holder and tells the person to start again after that process ends, and the database stays at version 13

### Requirement: The server migrates before it binds

`runServe` MUST open the database, and thus run each pending migration, before it binds its port. A failure of the open MUST stop the start before the bind and before the write of the discovery file.

#### Scenario: No request during the migration

- **GIVEN** a database at version 13
- **WHEN** the server starts
- **THEN** the port answers no request before migration 14 commits

#### Scenario: A failed migration starts no server

- **GIVEN** a database at version 13, and a copy that fails with `SQLITE_FULL`
- **WHEN** the server starts
- **THEN** the process exits with the message of `migration_failed`, binds no port, and writes no discovery file

### Requirement: Migration 14 moves the analyses and the inputs

Migration 14 MUST move each analysis whose project is NULL or gone into the project of its folder. It MUST read the taken project names once, MUST insert the folder projects in one statement, and MUST move their analyses in one statement. It MUST give a home to a project with no home only when its analyses are all in one anchor that has a row and no folder project, and that holds no analysis of another project.

It MUST read the inputs in the order of the `created_at` of their analysis and then of their rowid. It MUST resolve the path of each input with no read of the disk, to the canonical form of `source_items.path`: an anchored path against `cached_path` of its anchor, and a path with no anchor alone. A path in the win32 form MUST resolve with `path.win32`. Each resolved input MUST become an item of the Local files source of the project of its analysis, also an input that the source rules refuse, because the migration applies no source rule. A project MUST get its source at its first resolved input, and a project with no resolved input MUST get no source. Each distinct path of a project MUST give one item, with an id that the code mints. Its `is_dir` and its `created_at` MUST come from the first input at that path in the order of the read: the kind of that input, and the `created_at` of its analysis. The entries MUST obey the clash rule in the order of the read.

These inputs MUST become no item, and MUST go to the log at `warn`:

- an anchored input whose anchor row is gone, or whose cached path is in neither form
- an input with no anchor whose path is in neither form
- an input that resolves to a root

It MUST make no row of `source_states`, of `source_reports`, or of `source_item_states`. Each item that it makes MUST be live. After its last insert of an item, it MUST test in one statement that no key of a source is a prefix of another key of that source, and MUST then make `trg_source_items_entry_insert`. A failed test MUST roll back the migration, because it is an error of the clash rule in the code. A hand edit MUST NOT fail the migration.

#### Scenario: A project in a folder with no anchor row gets no home

- **GIVEN** a project whose only analysis names an anchor whose row is gone (an edit with the foreign keys off)
- **WHEN** migration 14 runs
- **THEN** the migration succeeds, and the project keeps a NULL `anchor_id`

#### Scenario: A refused input becomes an item

- **GIVEN** an analysis with the input `/Users/u/.ssh/id_rsa`
- **WHEN** migration 14 runs
- **THEN** the Local files source of the project of the analysis has the item `/Users/u/.ssh/id_rsa` with the entry `id_rsa`, and no row in `source_states` or `source_reports`

#### Scenario: An input with no anchor row is skipped

- **GIVEN** an anchored input whose anchor row is gone
- **WHEN** migration 14 runs
- **THEN** no item is made for it, the log names it at the level `warn`, and the migration succeeds

#### Scenario: An anchored dot becomes an item of the folder

- **GIVEN** an analysis in the anchor at `/data/trial` with the anchored input `.`
- **WHEN** migration 14 runs
- **THEN** the source of the project of the analysis has the folder item `/data/trial` with the entry `trial`

#### Scenario: A raw relative dot is skipped

- **GIVEN** an analysis with the input `.` and no anchor (a hand edit)
- **WHEN** migration 14 runs
- **THEN** no item is made for it, the log names it at the level `warn`, and the migration succeeds

#### Scenario: A root input is skipped

- **GIVEN** an analysis with the input `/` and no anchor
- **WHEN** migration 14 runs
- **THEN** no item is made for it, the log names it at the level `warn`, and the migration succeeds

#### Scenario: A win32 input becomes an item in the win32 form

- **GIVEN** an analysis in the anchor with the cached path `C:\trial`, with the anchored input `data\x.csv`, and the raw input `D:\ref\genes.tsv`
- **WHEN** migration 14 runs
- **THEN** the source of the project of the analysis has the items `C:\trial\data\x.csv` (entry `data/x.csv`) and `D:\ref\genes.tsv` (entry `ref/genes.tsv`), and the project of the folder has the name `trial`

#### Scenario: A path with a trailing slash becomes canonical

- **GIVEN** an analysis with the input `/data/counts/` and no anchor
- **WHEN** migration 14 runs
- **THEN** the item `/data/counts` exists, with the entry `counts`

#### Scenario: The oldest analysis keeps the plain folder name

- **GIVEN** analyses `a1` and `a2` of project `p1`, where `a2` was made later, with the inputs `/b/x/counts.csv` of `a2` and `/a/x/counts.csv` of `a1`
- **WHEN** migration 14 runs
- **THEN** the item `/a/x/counts.csv` has the entry `x/counts.csv` and the `created_at` of `a1` as its `created_at`, and the item `/b/x/counts.csv` has the entry `x-<8hex>/counts.csv`

#### Scenario: One path of one project gives one item

- **GIVEN** analyses `a1` and `a2` of project `p1`, both with the input `/data/x`, `a1` with the kind file and `a2` with the kind folder, and `a1` made first
- **WHEN** migration 14 runs
- **THEN** the source of `p1` has one item `/data/x`, with `is_dir` 0 and the `created_at` of `a1` as its `created_at`

#### Scenario: Two projects with one path get two sources

- **GIVEN** project `p1` and project `p2`, each with an analysis with the input `/data/x`
- **WHEN** migration 14 runs
- **THEN** `p1` and `p2` each have one source, and each source has an item `/data/x`

#### Scenario: The entry trigger guards each later insert

- **GIVEN** a database at version 13 with the inputs `/a/x/counts.csv` and `/b/y/counts.csv` of one project
- **WHEN** migration 14 runs, and a client then inserts an item of that source with the entry `y`
- **THEN** the migration succeeds, and the insert fails with `SQLITE_CONSTRAINT_TRIGGER`

#### Scenario: A project of many paths gets one source

- **GIVEN** project `p1` whose analyses hold 70 distinct input paths
- **WHEN** migration 14 runs
- **THEN** `p1` has one source with 70 items, each with a different entry

### Requirement: The runner refuses a version above its newest migration

When the version in `_migrations` is above the newest version of the migrations array, the runner MUST give `schema_too_new`, and it MUST write nothing. The message MUST name the database file, the version of the database, and the newest version that the CLI supports, and it MUST tell the person to run `inflexa upgrade`. The runner MUST do this test before its first write and again after its last migration, because a newer process can migrate while this process waits. When the wait for the lock times out, the runner MUST do this test before it gives the timeout.

#### Scenario: A newer database is refused

- **GIVEN** a database at one version above the newest migration
- **WHEN** the runner starts
- **THEN** it gives `schema_too_new` with a message that names the two versions and `inflexa upgrade`, and the database does not change

#### Scenario: A database becomes newer during the wait

- **GIVEN** a database with a pending migration, and a newer process that holds `db-migrate`
- **WHEN** the newer process migrates the database above the newest version of this process, and then releases the lock
- **THEN** the runner of this process applies nothing and gives the same error

#### Scenario: The lock times out on a newer database

- **GIVEN** a database with a pending migration, and a newer process that holds `db-migrate`
- **WHEN** the newer process migrates the database above the newest version of this process, and holds the lock past the deadline
- **THEN** the runner of this process gives `schema_too_new`, not the timeout

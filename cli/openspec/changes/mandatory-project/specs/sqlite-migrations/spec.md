## ADDED Requirements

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

When the copy before migration 14 fails, also with `SQLITE_FULL`, the runner MUST remove the partial file, MUST give `migration_failed` with a message that names the free space that the copy needs (the size of `agent.db` plus `agent.db-wal`), and MUST apply no migration. A full disk MUST refuse the migration, never only warn. A failed sync of the folder after the rename of the copy MUST give `migration_failed` with a message that names the written copy and the folder, and MUST apply no migration. On Windows the runner MUST NOT sync the folder, because a folder handle there refuses the sync.

#### Scenario: A failed copy refuses the migration

- **GIVEN** a database at version 13, and a copy that fails with `SQLITE_FULL`
- **WHEN** the runner starts
- **THEN** it gives `migration_failed` with a message that names the size of `agent.db`, no `.partial` file exists, and the database stays at version 13

#### Scenario: A failed sync of the folder refuses the migration

- **GIVEN** a database at version 13, and a folder that does not open for its sync after the rename of the copy
- **WHEN** the runner starts
- **THEN** it gives `migration_failed` with a message that names the written copy and the folder, `agent.db.pre-14` stays at version 13, and the database stays at version 13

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
- **WHEN** `inflexa serve` starts
- **THEN** the port answers no request before migration 14 commits

#### Scenario: A failed migration starts no server

- **GIVEN** a database at version 13, and a copy that fails with `SQLITE_FULL`
- **WHEN** `inflexa serve` starts
- **THEN** the process exits with the message of `migration_failed`, binds no port, and writes no discovery file

### Requirement: Migration 14 moves the analyses and the inputs

Migration 14 MUST move each analysis whose project is NULL or gone into the project of its folder. It MUST give a home to a project with no home only when its analyses are all in one anchor that has a row and no folder project, and that holds no analysis of another project. It MUST resolve the path of each input with no read of the disk: an anchored path against `cached_path` of its anchor, and a path with no anchor alone, both to the canonical form of `sources.path`. Each resolved input MUST become a source of its project, also an input that the source rules refuse, because the migration applies no source rule. The `is_dir` of a source MUST be the `is_dir` of the first input at its path in the order of the read. An input whose anchor row is gone, and an input with no anchor whose path is not absolute, MUST become no source, and MUST go to the log at `warn`. The `attached_at` of each link MUST be the greatest `created_at` of the analyses of that project with an input at that path. Migration 14 MUST keep each link of a project above 64 links, and MUST log each such project at `warn` with its count. It MUST make no row of `source_states` or of `source_reports`. A hand edit MUST NOT fail the migration.

#### Scenario: A project in a folder with no anchor row gets no home

- **GIVEN** a project whose only analysis names an anchor whose row is gone (an edit with the foreign keys off)
- **WHEN** migration 14 runs
- **THEN** the migration succeeds, and the project keeps a NULL `anchor_id`

#### Scenario: A refused input becomes a source

- **GIVEN** an analysis with the input `/Users/u/.ssh/id_rsa`
- **WHEN** migration 14 runs
- **THEN** a source with that path exists, linked to the project of the analysis, with no row in `source_states` or `source_reports`

#### Scenario: An input with no anchor row is skipped

- **GIVEN** an anchored input whose anchor row is gone
- **WHEN** migration 14 runs
- **THEN** no source is made for it, the log names it at the level `warn`, and the migration succeeds

#### Scenario: An anchored dot becomes a source of the folder

- **GIVEN** an analysis in the anchor at `/data/trial` with the anchored input `.`
- **WHEN** migration 14 runs
- **THEN** the source `/data/trial` exists, linked to the project of the analysis

#### Scenario: A raw relative dot is skipped

- **GIVEN** an analysis with the input `.` and no anchor (a hand edit)
- **WHEN** migration 14 runs
- **THEN** no source is made for it, the log names it at the level `warn`, and the migration succeeds

#### Scenario: A win32 input becomes a source in the win32 form

- **GIVEN** an analysis in the anchor with the cached path `C:\trial`, with the anchored input `data\x.csv`, and the raw input `D:\ref\genes.tsv`
- **WHEN** migration 14 runs
- **THEN** the sources `C:\trial\data\x.csv` and `D:\ref\genes.tsv` exist, linked to the project of the analysis, and the project of the folder has the name `trial`

#### Scenario: A path with a trailing slash becomes canonical

- **GIVEN** an analysis with the input `/data/counts/` and no anchor
- **WHEN** migration 14 runs
- **THEN** the source `/data/counts` exists

#### Scenario: The newest analysis gives the attach time

- **GIVEN** analyses `a1` and `a2` of project `p1`, where `a2` was made later, both with the input `/data/x`, and `a1` alone with the input `/data/y`
- **WHEN** migration 14 runs
- **THEN** the link of `p1` to `/data/x` has the `created_at` of `a2` as `attached_at`, and the link to `/data/y` has the `created_at` of `a1`

#### Scenario: A project above 64 links keeps each link

- **GIVEN** project `p1` whose analyses hold 70 distinct input paths
- **WHEN** migration 14 runs
- **THEN** `p1` has 70 links, and the log names `p1` at the level `warn` with the count 70

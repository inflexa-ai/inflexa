# data-model-storage Specification

## Purpose
The SQLite schema for the local data model — the columnar `anchors`/`projects`/`analyses` tables, the blob-free `analysis_inputs` table, and their indexes — defined as a forward-only migration history (v1 baseline plus versioned deltas) with identity → core → FK column ordering. Chat/session state lives in the harness Postgres thread store, not here.

## Requirements

### Requirement: Single forward-only baseline migration

The data-model schema SHALL be defined as the `version: 1` baseline in `src/db/primary_migrations.ts` plus subsequent forward-only versioned migrations, each applied in one transaction by the existing versioned runner. The baseline SHALL remain byte-stable (it keeps creating the historical chat tables so already-applied histories replay identically); migration `version: 2` SHALL drop the legacy chat tables (`sessions`, `messages`, `parts`) — the rows become permanently unreachable (their storage is freed for reuse, not scrubbed). Migration `version: 14` SHALL drop `analysis_inputs`. Tables SHALL be declared parent-before-child so every foreign key is a backward reference.

#### Scenario: Fresh database ends without chat tables

- **WHEN** the migration runner executes against a database with no applied migrations
- **THEN** each migration is applied in order, 1 and 2 first
- **AND** the `anchors`, `projects`, `analyses`, `sources`, and `source_items` tables exist
- **AND** the `sessions`, `messages`, `parts`, and `analysis_inputs` tables do not exist

#### Scenario: Existing database drops the chat tables

- **WHEN** the runner executes against a database whose latest applied migration is 1
- **THEN** migration 2 drops `sessions`, `messages`, and `parts` (and their indexes) in one transaction

#### Scenario: Parent tables precede children

- **WHEN** the baseline SQL is read top to bottom
- **THEN** `anchors` and `projects` are declared before `analyses`, and `analyses` before `analysis_inputs`, so each FK references an already-declared table

### Requirement: Columnar entity tables (no JSON data blob)

The `anchors`, `projects`, and `analyses` tables MUST store one typed column per entity field — NOT a single JSON `data` blob — so rows are filtered, ordered, and joined directly in SQL. Columns MUST follow the house order: the identity triple (`id`, `created_at`, `updated_at`) first and colocated, then core data, then foreign keys last. A column that a later migration adds with `ALTER TABLE … ADD COLUMN` appends after the foreign keys. SQLite cannot insert a column in place, and a rebuild of a parent table cascades into its children.

#### Scenario: Anchors table shape

- **WHEN** the migration has been applied
- **THEN** `anchors` has columns `id` (primary key), `created_at`, `updated_at`, `cached_path`, `marker_written`, `last_seen` — and no `data` column and no `drive_id` column

#### Scenario: Projects table shape

- **WHEN** the migrations ran
- **THEN** `projects` has columns `id` (primary key), `created_at`, `updated_at`, `name` (`UNIQUE`), `description`, `tags`, `anchor_id` in that order — and no `data` column and no `archived_at` column
- **AND** `anchor_id` is nullable and references `anchors(id)` with `ON DELETE SET NULL`

#### Scenario: Analyses table shape and FKs

- **WHEN** the migrations ran
- **THEN** `analyses` has columns `id`, `created_at`, `updated_at`, `name`, `slug`, `provenance`, `provenance_chain_hash`, `provenance_signature`, `provenance_prev_chain_hash`, `anchor_id`, `project_id`, `last_activity_at` in that order
- **AND** `anchor_id` is `NOT NULL` and references `anchors(id)`
- **AND** `project_id` references `projects(id)`, and the triggers `trg_analyses_project_insert` and `trg_analyses_project_update` refuse NULL; the column declaration has no `NOT NULL`, because `analyses` is never rebuilt
- **AND** `last_activity_at` is a `NOT NULL` integer of epoch milliseconds
- **AND** there is no `data`, `goals`, `synced_analysis_id`, `archived_at`, or `output_directory` column — the workspace root is derived from anchor + slug, never stored

#### Scenario: The activity column is backfilled

- **GIVEN** an analysis row from before the activity column
- **WHEN** the migration adds the column
- **THEN** the `last_activity_at` of the row equals its `updated_at`

### Requirement: Slug is unique within an anchor

The `analyses` table SHALL enforce `UNIQUE (anchor_id, slug)`, because the analysis workspace — run artifacts, reports, and provenance exports — lives at `<anchorPath>/.inflexa/analyses/<slug>/`, and two analyses sharing a home anchor must not collide there. The constraint is also what makes the harness workspace-root resolver realization injective. The slug SHALL be fixed at the creation of the analysis: a rename changes only the name, thus the workspace never moves.

#### Scenario: Duplicate slug within one anchor is rejected

- **WHEN** two analyses with the same `slug` are inserted under the same `anchor_id`
- **THEN** the second insert trips the `UNIQUE (anchor_id, slug)` constraint

#### Scenario: A rename keeps the slug

- **GIVEN** an analysis with the name `trial` and the slug `trial`
- **WHEN** `renameAnalysis` gives it the name `final`
- **THEN** its slug stays `trial`

### Requirement: Lookup indexes

The migrations MUST leave exactly these explicitly-declared indexes:

- the FK lookup indexes `idx_analyses_anchor` on `analyses(anchor_id)` and `idx_run_seen_marks_analysis` on `run_seen_marks(analysis_id)`
- `uq_sources_project_kind` on `sources(project_id, kind)`, which keeps one source of each kind for each project and serves the FK lookup of `sources.project_id`
- `idx_source_items_walk` on `source_items(source_id, iif(is_dir, entry || '/', entry))` where `removed_at IS NULL`, which gives the live items of a source in the order of the walk of a pass
- the unique index `uq_source_items_entry` on `source_items(source_id, entry_key)`, which serves the FK lookup of `source_items.source_id`, and the unique partial index `uq_source_items_path` on `source_items(source_id, path)` where `removed_at IS NULL`
- `idx_source_items_live` on `source_items(source_id, entry_key)` where `removed_at IS NULL`, which serves the item list and its count with no read of a tombstone
- `idx_source_items_tombstones` on `source_items(source_id, removed_at, id)` where `removed_at IS NOT NULL`, which serves the keyset read of the tombstones of a source
- `idx_source_items_removed_path` on `source_items(source_id, path)` where `removed_at IS NOT NULL`, which serves the tombstone path probe during C40 folder allocation
- `idx_analyses_project_activity` on `analyses(project_id, last_activity_at, id)`, which serves the FK lookup of `analyses.project_id` and the sibling read of the view of a project
- `idx_source_states_pending` on `source_states(source_id)` where `profile_pending = 1`, which no statement reads
- `idx_analyses_activity` on `analyses(last_activity_at, id)`, which serves the activity order of the analysis list
- `uq_projects_anchor` on `projects(anchor_id)` where `anchor_id IS NOT NULL`, which keeps one project for each folder
- `idx_llm_usage_scope` on `llm_usage(scope_kind, scope_id)`
- `idx_prov_log_subjects_analysis` on `prov_log_subjects(analysis_id)`, which serves the FK lookup of the delete of an analysis
- `idx_ps_flight_subs_flight` on `package_store_flight_subscriptions(flight_id)`, and the two unique partial indexes `uq_ps_flight_subs_analysis` on `(flight_id, analysis_id)` where `analysis_id IS NOT NULL` and `uq_ps_flight_subs_host` on `(flight_id)` where `analysis_id IS NULL`
- `uq_evidence_pins_evidence`, the unique index on `evidence_pins(analysis_id, kind, evidence_id)`, which keeps one pin for each evidence of an analysis and serves the FK lookup
- the unique partial indexes of `file_keys` that keep one row for each key, for each live path, and for each identity of an owner: `uq_file_keys_source_key`, `uq_file_keys_source_path`, `uq_file_keys_source_identity`, `uq_file_keys_analysis_key`, `uq_file_keys_analysis_path`, and `uq_file_keys_analysis_identity`, each over the rows of its kind of owner, which also serve the FK lookups
- `uq_picker_pins_path`, the unique index on `picker_pins(path)`
- `idx_recent_files_scope` on `recent_files(analysis_id, updated_at)`, which serves the newest-first read of one scope and the FK lookup
- the two unique partial indexes that keep one row for each path of a scope: `uq_recent_files_analysis` on `recent_files(path, analysis_id)` where `analysis_id IS NOT NULL`, and `uq_recent_files_machine` on `recent_files(path)` where `analysis_id IS NULL`

The chat-table indexes are dropped with their tables by migration 2. Migration 14 drops `idx_analyses_project` and the indexes of `analysis_inputs` with that table. `legacy_input_moves`, `source_item_states`, and `source_reports` have no declared index, and `source_states` has only the partial index above: `uq_source_items_entry` leads with the foreign key, and the primary key of `source_item_states`, of `source_states`, of `source_reports`, and of `legacy_input_moves` is or leads with its foreign key, thus each serves the FK lookup. SQLite's own `sqlite_autoindex_*` entries (backing the `PRIMARY KEY`/`UNIQUE` constraints, also the primary key of `source_items`) are outside this set — they are implicit, not declared.

#### Scenario: FK lookup indexes exist

- **WHEN** all migrations have been applied
- **THEN** exactly those named indexes exist over their stated columns, and no other explicitly-declared index does
- **AND** `idx_sessions_analysis`, `idx_messages_session`, `idx_parts_message`, and `idx_parts_session` do not exist

### Requirement: Provenance integrity columns in the baseline schema

The `version: 1` baseline in `src/db/primary_migrations.ts` SHALL declare four provenance columns on the `analyses` table — `provenance TEXT`, `provenance_chain_hash TEXT`, `provenance_signature TEXT`, and `provenance_prev_chain_hash TEXT` — in that order. There is no separate `ALTER TABLE` / `version: 2` / `version: 3` migration; the columns exist from the first migration. Per the house column order they sit as core data: after `slug` and before the `anchor_id`/`project_id` foreign keys. A row has `NULL` in all four until its first signed flush.

#### Scenario: Baseline creates all four provenance columns

- **WHEN** the migration runner executes against a fresh database
- **THEN** migration 1 is applied and `analyses` has `provenance`, `provenance_chain_hash`, `provenance_signature`, and `provenance_prev_chain_hash` columns
- **AND** the `_migrations` ledger records migration 1 (followed by the later versioned migrations)

#### Scenario: Column ordering follows house convention

- **WHEN** the baseline SQL is read
- **THEN** the four provenance columns appear after `slug` (core data) and before `anchor_id`/`project_id` (foreign keys)

### Requirement: DB accessors for integrity columns

The system SHALL provide `getAnalysisIntegrity(id): Result<AnalysisIntegrity | null, DbError>` in `src/db/primary_query.ts`, where `AnalysisIntegrity` carries all four integrity columns — `{ provenance, prevChainHash, chainHash, signature }`, each `string | null` — read in a single query (the verifier's one DB round-trip); an unknown id resolves to `null` on the ok channel. `updateAnalysisProvenance(id, provenance, chainHash, signature)` in `src/db/primary_mutation.ts` SHALL require all three values (unsigned provenance is never written) and persist them in a single `UPDATE` that atomically rotates the chain — copying the current `provenance_chain_hash` into `provenance_prev_chain_hash` before the new values land — returning rows changed.

#### Scenario: Read integrity columns

- **WHEN** `getAnalysisIntegrity(id)` is called for an analysis with stored integrity data
- **THEN** it returns `provenance`, `provenance_prev_chain_hash`, `provenance_chain_hash`, and `provenance_signature` from one query
- **AND** an unknown id yields `ok(null)`, not an error

#### Scenario: Write provenance with integrity

- **WHEN** `updateAnalysisProvenance(id, prov, chainHash, signature)` is called
- **THEN** `provenance`, `provenance_chain_hash`, and `provenance_signature` are updated and `provenance_prev_chain_hash` receives the prior chain hash, all in one statement

### Requirement: The seen marks of the runs

A migration MUST add two tables that record which terminal run the person saw on this machine:

- `run_seen_marks`: the columns `run_id` (`TEXT PRIMARY KEY`), `seen_at` (`INTEGER NOT NULL`, epoch milliseconds), and `analysis_id` (`TEXT NOT NULL`, referencing `analyses(id)` with `ON DELETE CASCADE`), in that order.
- `run_seen_baseline`: the one column `since` (`INTEGER NOT NULL`, epoch milliseconds). The migration MUST write one row with the time at which the migration runs.

A run lives in Postgres, thus `run_id` references no SQLite table. A terminal run that ended before `since` counts as seen with no mark. The delete of an analysis row removes its marks through the cascade.

#### Scenario: The migration writes the baseline

- **WHEN** the migration that adds the marks runs at time T
- **THEN** `run_seen_baseline` holds one row, and its `since` is T to the millisecond

#### Scenario: The marks go with their analysis

- **GIVEN** an analysis with two seen marks
- **WHEN** its row is deleted
- **THEN** `run_seen_marks` holds no mark of that analysis

### Requirement: The pins and the recent files of the picker

A migration MUST add two tables, with the columns in the house order:

- `picker_pins`: `id` (`TEXT PRIMARY KEY`), `created_at` and `updated_at` (`INTEGER NOT NULL`, epoch milliseconds), `path` (`TEXT NOT NULL`), `label` (`TEXT`, nullable), and `is_dir` (`INTEGER NOT NULL`).
- `recent_files`: `id` (`TEXT PRIMARY KEY`), `created_at` and `updated_at` (`INTEGER NOT NULL`, epoch milliseconds), `path` (`TEXT NOT NULL`), `is_dir` (`INTEGER NOT NULL`), and `analysis_id` (`TEXT`, nullable, referencing `analyses(id)` with `ON DELETE CASCADE`).

A pin has no analysis, because a pin is a fact of the machine. SQLite treats each `NULL` as distinct in a `UNIQUE` key, thus a partial index pair keeps one row for each path of a scope.

#### Scenario: One recent file for each path of the machine scope

- **GIVEN** a `recent_files` row of `/data/a.csv` with no analysis
- **WHEN** a second row of `/data/a.csv` with no analysis is inserted
- **THEN** the insert trips the unique constraint

#### Scenario: The recent files go with their analysis

- **GIVEN** an analysis with two `recent_files` rows
- **WHEN** its row is deleted
- **THEN** `recent_files` holds no row of that analysis

### Requirement: The sources of a project and their items

The schema MUST hold `sources` with the identity triple, with `id` `NOT NULL`, then `kind` with `CHECK (kind <> '')`, then `project_id`, `NOT NULL`, that references `projects(id)` with `ON DELETE CASCADE`. A source id MUST NOT be `project`. The unique index `uq_sources_project_kind` on `sources(project_id, kind)` MUST keep one source of each kind for each project. A source MUST have no column of a path, of a name, or of a staged state. The `SourceKind` union MUST hold the value set of `kind`, not a `CHECK` list, and this change MUST write only the kind `local`.

The schema MUST hold `source_items` with the identity triple first: `id` (the primary key, `NOT NULL`, a UUIDv7 that the code mints and never uses again), `created_at` (the first add of the path), and `updated_at`. Then `path`, `entry`, `entry_key`, `is_dir`, and `removed_at` (NULL for a live item, else the time of its remove), then `source_id` that references `sources(id)` with `ON DELETE CASCADE`. A remove MUST keep the row as a tombstone. The unique index `uq_source_items_entry` on `(source_id, entry_key)` MUST keep one entry key for each source, a tombstone included, thus no new item takes the entry of a tombstone while its row exists. It MUST NOT be partial, because it serves the cascade from `sources`. The unique index `uq_source_items_path` on `(path, source_id)` MUST keep one live item for each path in a source, and MUST be partial, `WHERE removed_at IS NULL`, thus a tombstone blocks no new item at its path. The partial index `idx_source_items_tombstones` on `(source_id, removed_at, id)` `WHERE removed_at IS NOT NULL` MUST serve the keyset read of the tombstones of a source. The partial index `idx_source_items_live` on `(source_id, entry_key)` `WHERE removed_at IS NULL` MUST serve the item list and its count, thus a tombstone costs them nothing. The `CHECK` of `path` MUST accept these forms, and no root (`/`, `X:\`, or `\\server\share`):

- the canonical POSIX form: absolute, no trailing `/`, no empty segment, and no `.` or `..` segment
- the canonical win32 form: a drive path `X:\...` with an upper-case drive letter, or a UNC path `\\server\share\...`, with `\` separators, no `/`, no trailing `\`, no empty, `.`, or `..` segment, and no device prefix

The `CHECK` of `entry` MUST accept a relative path of segments joined with `/`: not empty, no `/` at the start or at the end, and no empty, `.`, or `..` segment. `entry_key` MUST be the fold of the entry, `entry.normalize("NFC").toUpperCase().toLowerCase()`, and then `/`. One function of `src/lib/` MUST compute it, and MUST be the only writer of the column, because SQLite cannot compute a Unicode fold. The `CHECK` of `entry_key` MUST refuse a key that does not end with `/`, the key `/`, and a key whose count of `/` is not the count of the entry plus one.

The trigger `trg_source_items_entry_insert` MUST refuse each insert, of a live item or of a tombstone, whose key is a prefix of a key of its source, a tombstone included, or has such a key as a prefix. For a live insert, it MUST leave out only the live row of its own path, with `RAISE(ABORT, 'source_items.entry overlaps an entry of its source')`. It MUST use a range of `uq_source_items_entry` and one backward seek, and no `LIKE` or `GLOB`. Migration 14 MUST make it after its inserts. The trigger `trg_source_items_entry_update` MUST refuse each update of `entry`, `entry_key`, or `source_id`. The trigger `trg_source_items_tombstone` MUST refuse each update of `removed_at` of a tombstone, thus a tombstone never becomes live again. `is_dir` MUST have `CHECK (is_dir IN (0, 1))`. The partial index `idx_source_items_walk` on `source_items(source_id, iif(is_dir, entry || '/', entry))` `WHERE removed_at IS NULL` MUST give the items of a source in the order of the walk of a pass.

#### Scenario: A project has one Local files source

- **GIVEN** project `p1` with a source of the kind `local`
- **WHEN** a second source of the kind `local` for `p1` is inserted
- **THEN** the insert fails with `SQLITE_CONSTRAINT_UNIQUE`

#### Scenario: A source needs its project

- **GIVEN** no project row `p9`
- **WHEN** a source for `p9` is inserted
- **THEN** the insert fails with `SQLITE_CONSTRAINT_FOREIGNKEY`

#### Scenario: Two items at one path in one source are refused

- **GIVEN** source `s1` with the item `/data/counts`
- **WHEN** a second item of `s1` with the path `/data/counts` and another entry is inserted
- **THEN** the insert fails with `SQLITE_CONSTRAINT_UNIQUE`

#### Scenario: Two sources hold one path

- **GIVEN** source `s1` of project `p1` with the item `/data/counts`
- **WHEN** an item of source `s2` of project `p2` with the path `/data/counts` is inserted
- **THEN** the insert succeeds

#### Scenario: Two entries with one fold are refused

- **GIVEN** source `s1` with the item `/a/Data`, the entry `Data`, and the key `data/`
- **WHEN** an item of `s1` with the path `/b/data`, the entry `data`, and the key `data/` is inserted
- **THEN** the insert fails with `SQLITE_CONSTRAINT_TRIGGER`

#### Scenario: An entry never lands inside another entry

- **GIVEN** source `s1` with the entry `y/counts.csv`
- **WHEN** an item of `s1` with the entry `y` is inserted, and an item of `s1` with the entry `y/counts.csv/x`
- **THEN** each insert fails with `SQLITE_CONSTRAINT_TRIGGER`, and an item of `s1` with the entry `y.csv` succeeds

#### Scenario: A name with a pattern character is only a character

- **GIVEN** source `s1` with the entry `a%`
- **WHEN** an item of `s1` with the entry `ab` is inserted
- **THEN** the insert succeeds

#### Scenario: The entry of a tombstone stays taken

- **GIVEN** source `s1` with a tombstone at the path `/a/x`, with the entry `x` and the key `x/`
- **WHEN** a live item of `s1` at `/a/x` with the entry `x` is inserted, and then one at `/a/x` with the entry `a/x` and the key `a/x/`
- **THEN** the first insert fails with `SQLITE_CONSTRAINT_TRIGGER`, the second succeeds, and the tombstone row stays

#### Scenario: A tombstone insert obeys the exclusion

- **GIVEN** source `s1` with the live entry `x`
- **WHEN** a tombstone of `s1` with the entry `x/y` and the key `x/y/` is inserted
- **THEN** the insert fails with `SQLITE_CONSTRAINT_TRIGGER`

#### Scenario: A tombstone never becomes live again

- **GIVEN** a tombstone with a `removed_at`
- **WHEN** a client sets its `removed_at` to NULL, or to another time
- **THEN** the update fails with `SQLITE_CONSTRAINT_TRIGGER` and the message `source_items.removed_at never changes again`

#### Scenario: An entry never changes

- **GIVEN** an item with the entry `x`
- **WHEN** a client updates its `entry_key` to `y/`
- **THEN** the update fails with `SQLITE_CONSTRAINT_TRIGGER` and the message `source_items.entry never changes`

#### Scenario: A key that does not match its entry is refused

- **WHEN** an item with the entry `a/b` and the key `a/`, or the key `a/b`, is inserted
- **THEN** each insert fails with `SQLITE_CONSTRAINT_CHECK`

#### Scenario: A null id is refused

- **WHEN** an item, or a source, with a NULL id is inserted
- **THEN** the insert fails with `SQLITE_CONSTRAINT_NOTNULL`

#### Scenario: A path that is not canonical is refused

- **WHEN** an item with the path `/data/trial/`, `//a`, `/a/./b`, or `/a/../b` is inserted
- **THEN** each insert fails with `SQLITE_CONSTRAINT_CHECK`

#### Scenario: A canonical win32 path is accepted

- **WHEN** items with the paths `C:\data\counts`, `D:\x`, and `\\srv\share\trial` are inserted
- **THEN** each insert succeeds

#### Scenario: A win32 path that is not canonical is refused

- **WHEN** an item with the path `c:\data`, `C:\data\`, `C:\data/counts`, `C:\data\..\x`, or `\\?\C:\data` is inserted
- **THEN** each insert fails with `SQLITE_CONSTRAINT_CHECK`

#### Scenario: A root is refused

- **WHEN** an item with the path `/`, `C:\`, or `\\srv\share` is inserted
- **THEN** each insert fails with `SQLITE_CONSTRAINT_CHECK`

#### Scenario: A relative path is refused

- **WHEN** an item with the path `counts` is inserted
- **THEN** the insert fails with `SQLITE_CONSTRAINT_CHECK`

#### Scenario: An entry that is not a relative path is refused

- **WHEN** an item with the empty entry, or the entry `/a`, `a/`, `a//b`, `./a`, `a/..`, or `..`, is inserted
- **THEN** each insert fails with `SQLITE_CONSTRAINT_CHECK`, and the entries `.env` and `a/b` pass

#### Scenario: The walk order is the order of the record keys

- **GIVEN** source `s1` with the folder item `data` and the file item `data.csv`
- **WHEN** a pass reads the items of `s1` on `idx_source_items_walk`
- **THEN** it reads `data.csv` before `data`, because `.` comes before `/`

#### Scenario: A project delete deletes its source

- **GIVEN** project `p1` with no analysis, and its source `s1` with an item, an item state, a state, and a report
- **WHEN** the row of `p1` is deleted
- **THEN** no row of `s1` stays in `sources`, `source_items`, `source_item_states`, `source_states`, or `source_reports`

### Requirement: The state of a source

The schema MUST hold `source_states`, `WITHOUT ROWID`, with the columns in this order: `staged_bytes` with `CHECK (staged_bytes >= 0)`, `profile_pending` with `CHECK (profile_pending IN (0, 1))`, `blocked` with `CHECK (blocked IN (0, 1))` (default `0`, set while a refusal cleanup runs or failed so the view hides the source until a pass completes cleanly), and `source_id`, the primary key, that references `sources(id)` with `ON DELETE CASCADE`. No table of `agent.db` MUST have a column of a build channel, because the dev build has its own `agent.dev.db`. `source_states` MUST hold no refusal, because the source rules refuse an item and `source_item_states` holds the state of each item. It MUST hold no report of a pass, because the view and the start sweep read its rows. Migration 14 MUST make no row of it.

#### Scenario: One state for each source

- **GIVEN** source `s1` with a row of `source_states`
- **WHEN** a second row of `s1` is inserted
- **THEN** the insert fails with `SQLITE_CONSTRAINT_PRIMARYKEY`

#### Scenario: The state goes with its source

- **GIVEN** source `s1` with a row of `source_states`
- **WHEN** the row of `s1` in `sources` is deleted
- **THEN** no row of `s1` stays in `source_states`

### Requirement: The outcome of the last pass for each item

The schema MUST hold `source_item_states`, `WITHOUT ROWID`, with the columns in this order: `state` with `CHECK (state IN ('staged', 'refused', 'unreachable'))`, `rule` with `CHECK (rule IS NULL OR rule <> '')`, `reason` with `CHECK (reason IS NULL OR reason <> '')`, `staged_files`, `staged_bytes`, `skipped_files`, and `refused_files`, each `NOT NULL` with a `CHECK` of 0 or more, and `item_id`, the primary key, that references `source_items(id)` with `ON DELETE CASCADE`. A table `CHECK ((state = 'refused') = (rule IS NOT NULL))` MUST keep a rule only on a refused item, and a table `CHECK ((state = 'unreachable') = (reason IS NOT NULL))` MUST keep a reason only on an unreachable item. The table MUST have no state of a removal: the tombstone row is that state. The report of a pass MUST hold no state of an item. Migration 14 MUST make no row of it.

#### Scenario: A refused item has its rule

- **WHEN** a row with the state `refused` and no rule, and a row with the state `staged` and a rule, are inserted
- **THEN** each insert fails with `SQLITE_CONSTRAINT_CHECK`

#### Scenario: An unreachable item has its reason

- **WHEN** a row with the state `unreachable` and no reason, and a row with the state `staged` and a reason, are inserted
- **THEN** each insert fails with `SQLITE_CONSTRAINT_CHECK`

#### Scenario: The state goes with its item

- **GIVEN** item `i1` with a state row
- **WHEN** the row of `i1` in `source_items` is deleted
- **THEN** no row of `i1` stays in `source_item_states`

### Requirement: The report of the last pass of a source

The schema MUST hold `source_reports`, a rowid table, with the columns in this order: `report`, `NOT NULL` with `CHECK (json_valid(report))`, then `source_id`, the primary key, that references `source_states(source_id)` with `ON DELETE CASCADE`. Migration 14 MUST make no row of it.

#### Scenario: A report needs the state of its source

- **GIVEN** source `s1` with no row of `source_states`
- **WHEN** a `source_reports` row of `s1` is inserted
- **THEN** the insert fails with `SQLITE_CONSTRAINT_FOREIGNKEY`

#### Scenario: A report that is not JSON is refused

- **GIVEN** source `s1` with a row of `source_states`
- **WHEN** a `source_reports` row of `s1` with the report `{counts` is inserted
- **THEN** the insert fails with `SQLITE_CONSTRAINT_CHECK`

#### Scenario: The report goes with its source

- **GIVEN** source `s1` with a state and a report
- **WHEN** the row of `s1` in `sources` is deleted
- **THEN** no row of `s1` stays in `source_states` or in `source_reports`

### Requirement: The marks of the legacy move

The schema MUST hold `legacy_input_moves` (`analysis_id`, the primary key, that references `analyses(id)` with `ON DELETE CASCADE`), `WITHOUT ROWID`. Migration 14 MUST insert the id of each analysis that exists at the migration, in one statement.

#### Scenario: Each existing analysis is marked

- **GIVEN** a database at version 13 with analyses `a1` and `a2`
- **WHEN** migration 14 runs
- **THEN** `legacy_input_moves` holds `a1` and `a2`

#### Scenario: A new analysis has no mark

- **GIVEN** a database at version 14
- **WHEN** an analysis is inserted
- **THEN** `legacy_input_moves` holds no row for it

#### Scenario: A delete of an analysis deletes its mark

- **GIVEN** analysis `a1` with a mark
- **WHEN** `a1` is deleted
- **THEN** `legacy_input_moves` holds no row for `a1`

### Requirement: The project of an analysis is required and the project of a folder is unique

`projects` MUST have `anchor_id` that references `anchors(id)` with `ON DELETE SET NULL`, with a unique partial index where `anchor_id IS NOT NULL`. `analyses.project_id` MUST refuse NULL through the triggers `trg_analyses_project_insert` and `trg_analyses_project_update`, which abort with the message `analyses.project_id must not be NULL`. The schema MUST NOT rebuild `analyses`.

#### Scenario: A null project is refused

- **WHEN** an analysis with a NULL `project_id` is inserted
- **THEN** the insert fails with `SQLITE_CONSTRAINT_TRIGGER` and the message `analyses.project_id must not be NULL`

#### Scenario: A pruned anchor leaves its project

- **GIVEN** a project whose home is the anchor `n1`
- **WHEN** the anchor `n1` is deleted
- **THEN** the project stays with a NULL `anchor_id`

### Requirement: The project folder, the download folder, and the copy answer are stored

`source_items` MUST have `standing`, 0 or 1, and at most one live item of a source MUST have 1. `projects` MUST have `download_dir`, NULL or a canonical absolute path, and `copy_answer`, NULL, 0, or 1. The migration MUST give each existing item the value 0, and each existing project NULL in the two columns.

#### Scenario: A second standing item is refused

- **GIVEN** a source with a live standing item
- **WHEN** a second live item of that source is written with `standing` 1
- **THEN** the write fails with a constraint error

#### Scenario: An upgrade

- **GIVEN** a database of the version before, with a project and its items
- **WHEN** the migration runs
- **THEN** each item has `standing` 0, and the project has no download folder and no copy answer

### Requirement: The evidence pins

Migration 19 MUST add the table `evidence_pins`, with the columns in the house order: `id` (`TEXT NOT NULL PRIMARY KEY`), `created_at` (`INTEGER NOT NULL`, epoch milliseconds), `kind` (`TEXT NOT NULL`, `finding` or `file` by a `CHECK`), `evidence_id` (`TEXT NOT NULL`, not empty), and `analysis_id` (`TEXT NOT NULL`, referencing `analyses(id)` with `ON DELETE CASCADE`). A pin never changes, thus it has no `updated_at`. It MUST have no column of a project: its project is the one of its analysis.

#### Scenario: The pins go with their analysis

- **GIVEN** an analysis with two pins
- **WHEN** its row is deleted
- **THEN** `evidence_pins` holds no row of that analysis

#### Scenario: A database at version 18

- **WHEN** migration 19 runs on a database with projects and analyses
- **THEN** `evidence_pins` is empty, and no row of another table changes

### Requirement: The keys of the files

Migration 20 MUST add the table `file_keys`, with one row for each file that got a region. A row MUST have the key, the path in its owner, the identity of the file or `NULL`, and the time at which a pass did not find it, or `NULL`. Its owner is a source or an analysis, exactly one of them, with `ON DELETE CASCADE`. A key MUST be unique in its owner, two live rows of an owner MUST NOT have one path, and two rows of an owner MUST NOT have one identity. The migration MUST also add `staged_files.identity` (`NULL` until a pass reads it and while a record names no bytes, and empty when the file system gives none), `source_states.records_whole` with the default 0, `source_states.record_changes` for the count of the changes that are not of a pass, and `source_reports.unproven_places` (`NULL` when they are not known). Each change of the live items of a source MUST raise the count and set `records_whole` to 0.

#### Scenario: A deleted project

- **WHEN** a person deletes a project with a source that has keys
- **THEN** `file_keys` holds no row of that source

#### Scenario: A database at version 19

- **WHEN** migration 20 runs on a database with projects and sources
- **THEN** `file_keys` is empty, and no row of another table changes

### Requirement: The deleted projects

Migration 20 MUST add the table `deleted_projects`, with the id and the time of each project that a person deleted and whose data in Postgres can still exist. The transaction that deletes a project MUST write its row. A refused delete MUST write none.

#### Scenario: A refused delete

- **WHEN** a person deletes a project with an analysis
- **THEN** `deleted_projects` holds no row of that project

### Requirement: The deleted analyses
Migration 22 MUST add the table `deleted_analyses`, with the id and the time of each analysis that a person deleted and whose text can still be on the disk. It has no foreign key. The transaction that deletes an analysis MUST write its row. A later delete of the same id MUST give the row a later time, also when the clock goes back. A cleanup MUST remove only the rows that it read, with their time. A refused delete MUST write none. The migration MUST write one row for the analyses that an earlier CLI deleted.

#### Scenario: A refused delete
- **WHEN** the delete of an analysis is refused
- **THEN** `deleted_analyses` holds no row of that analysis

#### Scenario: The same id during a cleanup
- **WHEN** an analysis with the id of a deleted one comes back and is deleted again while a cleanup runs
- **THEN** its row stays, and the next cleanup removes its text

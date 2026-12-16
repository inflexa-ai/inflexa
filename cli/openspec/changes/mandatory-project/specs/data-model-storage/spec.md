## ADDED Requirements

### Requirement: The sources of a project

The schema MUST hold `sources` (the identity triple; `path`, unique, with a `CHECK` that accepts the canonical POSIX form (absolute, no trailing `/` except the path `/`, no empty segment, and no `.` or `..` segment) and the canonical win32 form (a drive path `X:\...` with an upper-case drive letter or a UNC path `\\server\share\...`, `\` separators, no `/`, no trailing `\` except a drive root, no empty segment, no `.` or `..` segment, and no device prefix); and `is_dir` with `CHECK (is_dir IN (0, 1))`), and `project_sources` (`attached_at`, then `project_id` and `source_id`, each with `ON DELETE CASCADE`, and the primary key of both). A source id MUST NOT be `project`. A source MUST have no anchor column and no column of a staged state.

#### Scenario: Two sources at one path are refused

- **GIVEN** a source with the path `/data/counts`
- **WHEN** a second source with the path `/data/counts` is inserted
- **THEN** the insert fails with `SQLITE_CONSTRAINT_UNIQUE`

#### Scenario: A path that is not canonical is refused

- **WHEN** a client inserts a source with the path `/data/trial/`
- **THEN** SQLite refuses the insert with `SQLITE_CONSTRAINT_CHECK`

#### Scenario: A canonical win32 path is accepted

- **WHEN** sources with the paths `C:\data\counts`, `D:\`, and `\\srv\share\trial` are inserted
- **THEN** each insert succeeds

#### Scenario: A win32 path that is not canonical is refused

- **WHEN** a source with the path `c:\data`, `C:\data\`, `C:\data/counts`, `C:\data\..\x`, or `\\?\C:\data` is inserted
- **THEN** each insert fails with `SQLITE_CONSTRAINT_CHECK`

#### Scenario: A relative path is refused

- **WHEN** a source with the path `counts` is inserted
- **THEN** the insert fails with `SQLITE_CONSTRAINT_CHECK`

### Requirement: The state of a source in each channel

The schema MUST hold `source_states`, `WITHOUT ROWID`, with the columns in this order: `channel` with `CHECK (channel IN ('production', 'development'))`, `staged_bytes` with `CHECK (staged_bytes >= 0)`, `profile_pending` with `CHECK (profile_pending IN (0, 1))`, `refused_rule` with `CHECK (refused_rule IS NULL OR refused_rule <> '')`, and `source_id` that references `sources(id)` with `ON DELETE CASCADE`. The primary key MUST be `(source_id, channel)`, and a table `CHECK (refused_rule IS NULL OR profile_pending = 0)` MUST keep a refused source without a pending profile. `source_states` MUST hold no report of a pass, because the view, the source list, and the start sweep read its rows. Migration 14 MUST make no row of it.

#### Scenario: A refused source has no pending profile

- **WHEN** a client writes a `source_states` row with a `refused_rule` and `profile_pending = 1`
- **THEN** SQLite refuses the write with `SQLITE_CONSTRAINT_CHECK`

#### Scenario: One state for each channel

- **GIVEN** source `s1` with a row for `production`
- **WHEN** a row for `development` of `s1` is inserted, and then a second row for `production`
- **THEN** the first insert succeeds, and the second fails with `SQLITE_CONSTRAINT_PRIMARYKEY`

#### Scenario: An unknown channel is refused

- **WHEN** a row with the channel `staging` is inserted
- **THEN** the insert fails with `SQLITE_CONSTRAINT_CHECK`

#### Scenario: The state goes with its source

- **GIVEN** source `s1` with a row for each channel
- **WHEN** the row of `s1` in `sources` is deleted
- **THEN** no row of `s1` stays in `source_states`

### Requirement: The report of the last pass of a source

The schema MUST hold `source_reports`, a rowid table, with the columns in this order: `report`, `NOT NULL` with `CHECK (json_valid(report))`, then `source_id` and `channel`. The primary key MUST be `(source_id, channel)`, and the foreign key `(source_id, channel)` MUST reference `source_states(source_id, channel)` with `ON DELETE CASCADE`. Migration 14 MUST make no row of it.

#### Scenario: A report needs the state of its channel

- **GIVEN** source `s1` with a `production` row of `source_states` only
- **WHEN** a `source_reports` row of `s1` for `development` is inserted
- **THEN** the insert fails with `SQLITE_CONSTRAINT_FOREIGNKEY`

#### Scenario: A report that is not JSON is refused

- **GIVEN** source `s1` with a `production` row of `source_states`
- **WHEN** a `source_reports` row of `s1` for `production` with the report `{counts` is inserted
- **THEN** the insert fails with `SQLITE_CONSTRAINT_CHECK`

#### Scenario: The report goes with its source

- **GIVEN** source `s1` with a state and a report in each channel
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

## MODIFIED Requirements

### Requirement: Single forward-only baseline migration

The data-model schema SHALL be defined as the `version: 1` baseline in `src/db/primary_migrations.ts` plus subsequent forward-only versioned migrations, each applied in one transaction by the existing versioned runner. The baseline SHALL remain byte-stable (it keeps creating the historical chat tables so already-applied histories replay identically); migration `version: 2` SHALL drop the legacy chat tables (`sessions`, `messages`, `parts`) — the rows become permanently unreachable (their storage is freed for reuse, not scrubbed). Migration `version: 14` SHALL drop `analysis_inputs`. Tables SHALL be declared parent-before-child so every foreign key is a backward reference.

#### Scenario: Fresh database ends without chat tables

- **WHEN** the migration runner executes against a database with no applied migrations
- **THEN** each migration is applied in order, 1 and 2 first
- **AND** the `anchors`, `projects`, `analyses`, `sources`, and `project_sources` tables exist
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

- the FK lookup indexes `idx_analyses_anchor` on `analyses(anchor_id)`, `idx_project_sources_source` on `project_sources(source_id)`, and `idx_run_seen_marks_analysis` on `run_seen_marks(analysis_id)`
- `idx_analyses_project_activity` on `analyses(project_id, last_activity_at, id)`, which serves the FK lookup of `analyses.project_id` and the sibling read of the view of a project
- `idx_source_states_pending` on `source_states(channel)` where `profile_pending = 1`, which serves the read of the pending profiles of a channel at the start sweep
- `idx_analyses_activity` on `analyses(last_activity_at, id)`, which serves the activity order of the analysis list
- `uq_projects_anchor` on `projects(anchor_id)` where `anchor_id IS NOT NULL`, which keeps one project for each folder
- `idx_llm_usage_scope` on `llm_usage(scope_kind, scope_id)`
- `idx_ps_flight_subs_flight` on `package_store_flight_subscriptions(flight_id)`, and the two unique partial indexes `uq_ps_flight_subs_analysis` on `(flight_id, analysis_id)` where `analysis_id IS NOT NULL` and `uq_ps_flight_subs_host` on `(flight_id)` where `analysis_id IS NULL`
- `uq_picker_pins_path`, the unique index on `picker_pins(path)`
- `idx_recent_files_scope` on `recent_files(analysis_id, updated_at)`, which serves the newest-first read of one scope and the FK lookup
- the two unique partial indexes that keep one row for each path of a scope: `uq_recent_files_analysis` on `recent_files(path, analysis_id)` where `analysis_id IS NOT NULL`, and `uq_recent_files_machine` on `recent_files(path)` where `analysis_id IS NULL`

The chat-table indexes are dropped with their tables by migration 2. Migration 14 drops `idx_analyses_project` and the indexes of `analysis_inputs` with that table. `legacy_input_moves` and `source_reports` have no declared index, and `source_states` has only the partial index above: the primary key of `source_states` and of `legacy_input_moves` leads with the foreign key, and the primary key of `source_reports` is its foreign key, thus each serves the FK lookup. SQLite's own `sqlite_autoindex_*` entries (backing the `PRIMARY KEY`/`UNIQUE` constraints, also `sources.path`) are outside this set — they are implicit, not declared.

#### Scenario: FK lookup indexes exist

- **WHEN** all migrations have been applied
- **THEN** exactly those named indexes exist over their stated columns, and no other explicitly-declared index does
- **AND** `idx_sessions_analysis`, `idx_messages_session`, `idx_parts_message`, and `idx_parts_session` do not exist

## REMOVED Requirements

### Requirement: Analysis inputs table without a data blob

**Reason**: Migration 14 moves each input into `sources` and `project_sources`, and drops `analysis_inputs`.

**Migration**: Requirement "The sources of a project".

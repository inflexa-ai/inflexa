## ADDED Requirements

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

## MODIFIED Requirements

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

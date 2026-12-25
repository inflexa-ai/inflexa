## ADDED Requirements

### Requirement: The evidence pins

Migration 19 MUST add the table `evidence_pins`, with the columns in the house order: `id` (`TEXT NOT NULL PRIMARY KEY`), `created_at` (`INTEGER NOT NULL`, epoch milliseconds), `kind` (`TEXT NOT NULL`, `finding` or `file` by a `CHECK`), `evidence_id` (`TEXT NOT NULL`, not empty), and `analysis_id` (`TEXT NOT NULL`, referencing `analyses(id)` with `ON DELETE CASCADE`). A pin never changes, thus it has no `updated_at`. It MUST have no column of a project: its project is the one of its analysis.

#### Scenario: The pins go with their analysis

- **GIVEN** an analysis with two pins
- **WHEN** its row is deleted
- **THEN** `evidence_pins` holds no row of that analysis

#### Scenario: A database at version 18

- **WHEN** migration 19 runs on a database with projects and analyses
- **THEN** `evidence_pins` is empty, and no row of another table changes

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
- `uq_picker_pins_path`, the unique index on `picker_pins(path)`
- `idx_recent_files_scope` on `recent_files(analysis_id, updated_at)`, which serves the newest-first read of one scope and the FK lookup
- the two unique partial indexes that keep one row for each path of a scope: `uq_recent_files_analysis` on `recent_files(path, analysis_id)` where `analysis_id IS NOT NULL`, and `uq_recent_files_machine` on `recent_files(path)` where `analysis_id IS NULL`

The chat-table indexes are dropped with their tables by migration 2. Migration 14 drops `idx_analyses_project` and the indexes of `analysis_inputs` with that table. `legacy_input_moves`, `source_item_states`, and `source_reports` have no declared index, and `source_states` has only the partial index above: `uq_source_items_entry` leads with the foreign key, and the primary key of `source_item_states`, of `source_states`, of `source_reports`, and of `legacy_input_moves` is or leads with its foreign key, thus each serves the FK lookup. SQLite's own `sqlite_autoindex_*` entries (backing the `PRIMARY KEY`/`UNIQUE` constraints, also the primary key of `source_items`) are outside this set — they are implicit, not declared.

#### Scenario: FK lookup indexes exist

- **WHEN** all migrations have been applied
- **THEN** exactly those named indexes exist over their stated columns, and no other explicitly-declared index does
- **AND** `idx_sessions_analysis`, `idx_messages_session`, `idx_parts_message`, and `idx_parts_session` do not exist

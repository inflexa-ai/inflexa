## MODIFIED Requirements

### Requirement: Versioned migrations for the cortex tables

`initCortexState(pool)` MUST apply the pending migrations of `src/state/migrations/` with the Kysely migrator, in the order of their names. The migrator MUST record each applied migration in the table `cortex_migration`, and it MUST use the table `cortex_migration_lock`. It MUST keep the two tables in the current schema of the pool.

A migration MUST NOT change after a release. A schema change MUST be a new migration, with a name that sorts after each existing name. A step that keeps data is the one exception to these rules, as this requirement describes below. The migrator MUST refuse a pending name that sorts before an applied name.

Each migration MUST set `lock_timeout` to 5 s for its transaction. Thus a statement that waits for a lock fails after 5 s, and it holds up the queries of the other sessions for 5 s at most. A migration MAY set a shorter `lock_timeout` for a statement that waits while its transaction holds the lock of a different table. That timeout MUST be greater than `deadlock_timeout`, because Postgres cancels an autovacuum that blocks the statement only at the deadlock check. The migration `20261210120000_give_each_artifact_an_owner_and_record_the_time_of_a_version` sets 2 s for the change of `cortex_report_versions`, which waits while the transaction holds `cortex_artifacts`.

The first migration, `20260927120000_baseline`, MUST hold only idempotent statements. Thus it applies to an empty database and to a database that an earlier harness made with its DDL at each start.

The tables, the columns, and the values that the migrations give in the current schema MUST NOT depend on a different schema of the database. A test schema shares its database with other test schemas, and a host database can hold a test schema from an earlier run. A probe of the catalog in a migration MUST read only `current_schema()`. A released migration that reads more than the current schema stays as it is, and a later migration MUST repair its result.

A later migration cannot restore a value that a released migration removed. Thus, when a released migration removes a value of the current schema because it reads a different schema, a step can keep that value. Only this case permits the step. The step MUST run before the code of the released migration, under its recorded name, in the same transaction. The step MUST read and write only the current schema, and it MUST change only what is necessary to keep the value. The code of the released migration MUST stay the same, thus a database that recorded the released migration runs nothing new.

The released migration `20261029120000_reference_the_run_mandate` has such a step. When the current schema holds `mandate_jti` and no `mandate_id`, the step adds `mandate_id` and copies each value of `mandate_jti` into it.

#### Scenario: Fresh database is initialized

- **WHEN** `initCortexState(pool)` runs against an empty database
- **THEN** the required tables exist with the documented indexes and types
- **AND** `cortex_migration` records the baseline

#### Scenario: A database from the DDL at each start gets the baseline

- **GIVEN** a database that an earlier harness made, with no `cortex_migration` table
- **WHEN** `initCortexState(pool)` runs
- **THEN** the baseline brings the tables to the current schema, and no row is lost
- **AND** `cortex_migration` records the baseline

#### Scenario: A start with no pending migration does not wait for a reader

- **GIVEN** a database where `cortex_migration` records each migration
- **AND** a different session holds an open transaction that read a cortex table
- **WHEN** `initCortexState(pool)` runs
- **THEN** it completes, because it runs no DDL

#### Scenario: A lock wait ends at the lock timeout

- **GIVEN** a pending migration that alters a table
- **AND** a different session holds an open transaction that read that table
- **WHEN** `initCortexState(pool)` runs
- **THEN** it fails with a lock timeout after 5 s
- **AND** `cortex_migration` records nothing, thus the next run applies the migration

#### Scenario: A different schema with the mandate reference does not remove it from a new schema

- **GIVEN** a schema of the database whose `cortex_runs` holds `mandate_id`
- **WHEN** `initCortexState(pool)` runs against a new, empty schema of the same database
- **THEN** `cortex_runs` of the new schema holds `mandate_id`, and it holds no `mandate_jti` and no `mandate_expires_at`

#### Scenario: A different schema with the mandate reference does not remove the values of an old schema

- **GIVEN** a schema of the database whose `cortex_runs` holds `mandate_id`
- **AND** a second schema whose `cortex_runs` holds `mandate_jti` with a value, and whose `cortex_migration` does not record `20261029120000_reference_the_run_mandate`
- **WHEN** `initCortexState(pool)` runs against the second schema
- **THEN** `cortex_runs` of the second schema holds `mandate_id` with that value
- **AND** it holds no `mandate_jti` and no `mandate_expires_at`

#### Scenario: A schema that lost the mandate reference gets the column again

- **GIVEN** a schema whose `cortex_migration` records `20261029120000_reference_the_run_mandate` and does not record `20261112120000_add_the_run_mandate_column_again`
- **AND** the `cortex_runs` of that schema holds no `mandate_id`
- **WHEN** `initCortexState(pool)` runs against that schema
- **THEN** `cortex_runs` of that schema holds `mandate_id`

#### Scenario: A wait that holds the lock of a different table ends sooner

- **GIVEN** the pending migration `20261210120000_give_each_artifact_an_owner_and_record_the_time_of_a_version`
- **AND** a different session holds an open transaction that read `cortex_report_versions`
- **WHEN** `initCortexState(pool)` runs
- **THEN** it fails with a lock timeout after 2 s, and no column of `cortex_artifacts` changes
- **AND** the timeout of that statement is greater than `deadlock_timeout`

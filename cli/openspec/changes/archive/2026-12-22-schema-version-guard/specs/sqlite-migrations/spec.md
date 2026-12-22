# Spec Delta

## ADDED Requirements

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

## MODIFIED Requirements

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

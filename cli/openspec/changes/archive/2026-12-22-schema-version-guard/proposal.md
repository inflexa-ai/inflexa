# Proposal

## Why

The migration runner gives `ok` when it finds no pending migration, also when the database is at a version that the binary does not know. An older CLI then opens the database of a newer CLI, and later fails on a removed column or writes rows in an old form. The guard must be in a release before a migration removes columns that an older CLI writes (issue 1100).

## What Changes

- The CLI refuses a database whose schema version is above its newest migration, at the open and at each later use of the connection. The refusal at the open does not change the database.
- The error names the database file, the two versions, and `inflexa upgrade`.
- `inflexa server start` prints why its child stopped during the start. Until now it gave only the exit code, and the reason was only in the server log.
- The `store`, `sandbox`, and `setup` commands that open the database in their own process stop with the same error.
- `inflexa store reclaim` and the debris pass delete nothing when they cannot read the live acquisitions.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `sqlite-migrations`: the runner refuses a version above its newest migration.
- `sqlite-connection`: the connection tests the version before each PRAGMA that writes and at each later use, and a refused connection closes with no checkpoint.
- `local-server`: a detached start that fails prints the output of its child as the reason.
- `package-store-management`: a delete of store content needs a database that answers.

## Impact

- `src/db/`, `src/server/serve.ts`, the command entries in `src/modules/libs/` and `src/modules/infra/setup.ts`, and their tests.
- No new dependency, no migration, no HTTP API change.
- A dev checkout that goes back to a branch with fewer migrations now stops at its own dev database.

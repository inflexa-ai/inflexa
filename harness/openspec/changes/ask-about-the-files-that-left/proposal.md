## Why

A person deletes a file, and the harness erases what it knows about the file only after 30 days, with a nightly job of the host that asks about each key of the database. A second nightly job looks for the index roots whose words wait. Each change of a file already starts a look at its index root, and that look comes after the change. Thus the look can ask one time, and both jobs go.

## What Changes

- A look keeps the key of each file that left the index root, and asks the host about these keys. What the harness knows about a gone file goes at once.
- **BREAKING** `findGoneKeys` is a dependency of the runtime. `cleanGoneFiles`, the 30 days, and `cortex_gone_files` go.
- **BREAKING** `profileIndexRoots` is a dependency of the runtime. After a look at a protected index root, the harness names the open index roots whose words started to wait, and the host starts their profiles.
- A drive that shows no file but had some is empty when the host calls the key of each listed file gone. Else the look fails as today.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `file-key`: the facts of a gone file go at the look, and not after 30 days.
- `index-root-data-profile`: a look at a protected index root asks the host for the profiles of the others, and an index root whose last files are deleted for good gets an empty profile.

## Impact

- Harness: `state/unlisted-keys.ts` in place of `state/gone-files.ts`, `state/listed-files.ts`, `state/outputs.ts`, `state/downloads.ts`, `tasks/gone-files.ts`, `tasks/index-root-items.ts`, `runtime/assemble.ts`, a migration.
- CLI: it gives the two dependencies. It calls no file gone, because a person can put a deleted file back, and it has no protected index root.
- Each other host gives the two dependencies, and removes its job of `cleanGoneFiles` in the same release. The host stops each replica of the earlier release before a replica of this release starts, because the migration drops a table that the earlier release writes.
- Two writes need PostgreSQL 18 (`RETURNING old`).

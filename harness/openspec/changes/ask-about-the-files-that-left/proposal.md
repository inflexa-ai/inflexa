## Why

A person deletes a file, and the harness erases what it knows about the file only after 30 days, with a nightly job of the host that asks about each key of the database. A second nightly job looks for the index roots whose words wait. Each change of a file already starts a look at its index root, and that look comes after the change. Thus the look can ask one time, and both jobs go.

## What Changes

- A look keeps the key of each file that left the index root, and asks the host about these keys. What the harness knows about a gone file goes at once.
- **BREAKING** `findGoneKeys` is a dependency of the runtime. `cleanGoneFiles`, the 30 days, and `cortex_gone_files` go.
- **BREAKING** `profileIndexRoots` is a dependency of the runtime. After a look at a protected index root, the harness names the open index roots whose words started to wait, and the host starts their profiles.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `file-key`: the facts of a gone file go at the look, and not after 30 days.
- `index-root-data-profile`: a look at a protected index root asks the host for the profiles of the others.

## Impact

- Harness: `state/unlisted-keys.ts` in place of `state/gone-files.ts`, `state/listed-files.ts`, `state/outputs.ts`, `state/downloads.ts`, `tasks/gone-files.ts`, `tasks/index-root-items.ts`, `runtime/assemble.ts`, a migration.
- CLI: it gives the two dependencies. It calls no file gone, because a person can put a deleted file back, and it has no protected index root.
- Cortex: its two nightly jobs go, after this release and not before it.

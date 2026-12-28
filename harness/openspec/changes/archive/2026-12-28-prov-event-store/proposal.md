# Proposal

## Why

The provenance of an analysis moves into a permanent, signed log (inflexa#1106). `entryOf` gives a fact its name and its content, but nothing keeps an entry. An entry that waits in memory for the log is lost when the process stops, and nothing knows of the loss.

## What Changes

- A new table of the harness, `cortex_prov_events`, keeps each fact. A caller waits for the row before its work counts as done, or puts the row into the transaction of its act.
- A recorder gives each stored fact its `order` in its scope, signs it, and appends it to the log of the host. A restart continues from the table.
- A fact that has no correct entry, or an entry that the log refuses, becomes a `gap` with the name and the `order` of the fact.
- A host turns the recorder on: `bootHarness` takes the log store, the signer, and the actors. With no such option, nothing runs.
- A purge of an analysis does not delete the rows, because they are the memory of the names and of the numbers.

No host gives the option, and no act of the harness reports a fact yet. Thus no user sees a change. The snapshot and the places that report the facts are later changes.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `provenance-recorder`: adds how a fact is kept, numbered, signed, and appended. The requirements on the name and on the content of an entry do not change.
- `analysis-purge`: names the kept facts in the list of what a purge does not reach.

## Impact

- Harness: a table with its migration, `src/state/prov-events.ts`, `src/provenance/recorder.ts`, an option of `bootHarness`, and the comment of the purge.
- The entry point of the package loads `@inflexa-ai/prov-kernel`. It is a peer dependency already.

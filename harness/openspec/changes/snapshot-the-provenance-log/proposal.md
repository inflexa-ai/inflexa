# Proposal

## Why

The log of an analysis holds one entry for each fact, and a reader makes the document of the analysis from all of them (inflexa#1106). For a large analysis, each reader must get each entry first. A signed `snapshot` gives the reader one document that holds the log up to one leaf, thus the reader needs only the later entries. An export has the document only when a snapshot names it.

Nothing calls the recorder yet. The snapshot comes before the first caller, because a run and a chat need no change for it.

## What Changes

- The recorder makes a snapshot of an analysis 60 seconds after it sent the last kept fact of it to the log. No other code asks for one.
- The recorder folds the entries of the log from the first leaf through the newest one at the start of the read. It never uses its own memory of the facts, and it never reads an earlier snapshot.
- The recorder signs a snapshot only when each leaf that it read agrees with the chain of the log.
- The contract of the log of a host gets two functions: one reads a page of leaves, and one stores a document under its digest.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `provenance-recorder`: the recorder also makes the signed snapshots of the log.

## Impact

- `src/provenance/snapshot.ts` (new), `src/provenance/recorder.ts`, and the public types of `ProvLogStore`.
- **BREAKING** for a host that gives a log: `ProvLogStore` needs `read` and `writeDocument`. No host gives one today.
- No table, no migration, no new dependency, and no new setting.

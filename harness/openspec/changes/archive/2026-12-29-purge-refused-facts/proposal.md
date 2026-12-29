# Proposal

## Why

When a person deletes an analysis, the content of each provenance fact that the log refused stays in the table for all time, for example a command line, a file path, or the text of a plan (inflexa#1106). The recorder keeps that content because the row is its only copy. No code reads it, and after the deletion nobody can want it. The user decided that the deletion also empties this content, and that the row keeps its name, its number, and its reason. A fact can also get its refusal after the deletion. Then the content must not stay either.

Nothing calls the recorder yet. The repair comes before the first caller.

## What Changes

- The purge of an analysis empties the content of each fact that is a gap. The row stays.
- The purge remembers the id of the analysis. A fact that becomes a gap after the purge keeps no content.
- A fact that waits for the log keeps its content until the log has it, as before.
- The boot fails with an error, and the process goes on, when the system database of DBOS cuts the connection of the check of the pool.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `analysis-purge`: the purge empties the content of the gaps, and it remembers the id of the analysis.
- `provenance-recorder`: a gap keeps its content only while its analysis is not purged.
- `run-launch`: the check of the pool also fails the boot when the server cuts its connection.

## Impact

- `src/state/purge-analysis.ts`, `src/state/prov-events.ts`, and one migration that makes a small table and stops the statistics of the column `delta`.
- The public types do not change. A host that records facts must keep the log of a purged analysis open, and the contract of `ProvLogStore` says it.

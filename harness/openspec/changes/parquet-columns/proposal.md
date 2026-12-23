# Proposal

## Why

An agent writes a table as Parquet by default, and the harness reads column names from delimited text only. Thus a search for a column name does not find the new outputs of a step.

## What Changes

- The item of a Parquet table that a step wrote holds its column names, from the footer of the file.
- The notes of a step and of a profile name the columns of a Parquet table, thus the search by meaning and the search by a column find it, also through a group.
- The Parquet headers of one registration, one profile, or one listing of a report session share one limit of time and one decode slot.
- The harness reads a Parquet header with one pass over the footer, with no library, thus no crafted footer passes the memory of a decode worker.
- The notes of a step take the columns from its registration, and read no header a second time.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `project-items`: the columns of a Parquet table, and the bounds of their read.

## Impact

- Harness: `input-scan/parquet-header.ts`, `report-model/parquet-footer.ts`, `workspace/decode-tasks.ts`, `workspace/table-columns.ts`, `execution/artifact-registration.ts`, `execution/post-step-pipeline.ts`, `tasks/profile-notes.ts`, `tools/report-session/list-artifacts.ts`.
- No migration, no new dependency, and no change of a contract: the columns of an item stay a list of names.
- An item from before this change gets its columns when its step or its profile runs again.

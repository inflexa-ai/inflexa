# Proposal

## Why

The harness lists the files of a source by itself (its change `item-record`), and it has no record of a staged file any more. The pass still needs to know which staged copy belongs to which version of a file of the person. No other host has that state.

## What Changes

- The pass keeps its records in the SQLite database of the server, in the table `staged_files`.
- The view port gives `output: null` for each analysis, because the outputs of a local analysis are in no source.
- The port of the downloads gives the version of each file that it staged, thus the lineage of a result reaches the download of its input.
- The delete of a source deletes its records by a foreign key. The calls that delete records of the harness go.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `project-sources`: where the record of a staged file is, and the version of a completed download.
- `projects`: a move of an analysis moves its files in the records of the harness.
- `prov-harness-bridge` and `harness-runtime`: the names of the records of the harness.

## Impact

`db/` (migration 17), `modules/staging/pass.ts`, `server/source_queue.ts`, `modules/project/project.ts`, and the routes of the artifacts and of the file browser, whose answers do not change. The first pass of each source after the update stages each file again, with one read of its bytes.

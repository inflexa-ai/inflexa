# Proposal

## Why

Directly after a first listing, or on a new install, a search of a project takes seconds or does not end: 2 to 8 s with 4,000 outputs and 10,000 files, and more than 20 s with 20,000 outputs and 50,000 files. The statistics of the database do not know the project yet. The database then expects one row for the list of the covered files, and it reads the whole list again for each file.

## What Changes

- No part of the statement of the search compares a set of rows with each file. A set of keys is one value, and the test of a file is one key lookup.
- The hits, their order, and the cursor stay. One wrong comparison goes: the search by meaning compared the key of a group or a dimension of an index root (`group/<name>`, `dimension/<name>`) with the paths of the covered files, and it dropped the note when the two texts were equal. The search by words never did this.
- The read of the notes of a list of paths (`queryFileNotes`) has the same defect since the rule of the protected drives: up to 1.7 s for 100 paths. It now reads the items of a page one time.

## Capabilities

### Modified Capabilities

- `project-file-index`: the cost of a search and of the read of the notes of a list of paths does not depend on the statistics of the database.

## Impact

- `harness/src/state/file-search.ts` and `harness/src/state/file-notes.ts`. No migration, no new value for a host.

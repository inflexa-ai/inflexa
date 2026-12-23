# Proposal

## Why

Three tables hold one row for each file: `cortex_index_root_files` (files of a drive), `cortex_artifacts` (outputs), and `cortex_file_index` (search). They disagree. A failed embedding loses a file from the search and turns off a check of the synthesis. A host that reads its drives from a storage writes no staged record, thus each of its drives gets an empty profile.

## What Changes

- **BREAKING** One record for each file and each dataset, `cortex_items`, replaces the three tables. It holds facts of the host only. It always lands.
- **BREAKING** The words of agents move to `cortex_file_notes`: the note on an item, a group, or a dimension, with an optional embedding.
- The harness writes the items of a drive from `HostFiles.list`. A trigger and a refresh compare the listing with the items and write only the difference. An embedder records no staged file any more.
- An output in a drive has an item, and no model is asked about it. A search gives one hit for one file. **BREAKING** `ProjectView` gives the output place of the own analysis and of each sibling.
- A Zarr store, a 10x folder, an indexed file, and a DICOM series of a drive are one item, found by their metadata.
- A file with no note is found by its path and its columns. The tier `raw` and the option `includeRaw` go.
- An input edge of a project file names the version of the file, not a hash.
- The CLI keeps the state of its staging in its own database.
- The old `search_*` tables and their move go.

## Capabilities

### New Capabilities
- `project-items`: the record of each file and each dataset, who writes it, how the items of a drive follow its listing, and what a dataset is.

### Modified Capabilities
- `project-file-index`: the notes, the text that is embedded, and the search over items and notes.
- `index-root-data-profile`: the input set comes from the listing, and the outputs of a known analysis stay out of the model.
- `project-read-view`: the view gives the output place of an analysis.
- `project-staging`: no staged record.
- `project-downloads`: the ledger names a version, and it does not depend on an item.
- `exec-provenance-lineage`: a project read names a version.
- `artifact-manifest`, `cortex-state-layer`, `run-state-persistence`: the ledger of the outputs is the items.
- `session-file-sync`: a session file is one item.
- `step-interpretation-summary`: the summary is an item with a note.
- `analysis-purge`: the tables that a purge deletes.

## Impact

- Harness: `state/`, the profile tasks, the post-step pipeline, the session files, `workspace_search`, the reconcile, the downloads, the input scan, one migration.
- CLI: the staging pass and its state (a change of its own in `cli/openspec`), the artifact page, the file browser, the view port.
- Managed host, same release: the output place in the view, the SQL of its timeline on `cortex_artifacts`, the removal of a drive.
- Clients: no answer of a route changes.

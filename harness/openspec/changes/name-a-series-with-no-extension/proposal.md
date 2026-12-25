# Proposal

## Why

Many scanners write the slices of a series with no extension, for example `I10` and `I20`, and Siemens writes `.IMA`. The harness takes only `.dcm` files as slices. Thus such a folder is a plain folder of files, the app cannot open its series, and nothing says why.

## What Changes

- The files `.ima`, and the files with no extension, can be the slices of a series.
- The proof stays: the `DICM` mark and one series in the first bytes of at most four files of the folder.
- A folder with two or more `.dcm` files stays as today: only these are its slices.
- The item of a series says whether its slices are only `.dcm` files. That fact decides which files are its members.
- A dataset below a series keeps its item when the slices do not read.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `project-items`: the names of the slices of a series, and the fact that the item keeps.

## Impact

- `harness/src/input-scan/datasets.ts`, `harness/src/state/items.ts`, `harness/src/tasks/stored-listing.ts`, `harness/src/execution/reconcile-manifest.ts`.
- One migration: `cortex_items.any_slice_name`, with `false` for each stored row. No contract changes: `queryDatasets` and the artifact page give what they gave.
- A drive gets the new items at its next listing. A client that shows a series needs the same rule for the names.

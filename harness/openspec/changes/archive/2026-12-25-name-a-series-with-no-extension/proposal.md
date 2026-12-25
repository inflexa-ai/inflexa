# Proposal

## Why

Many scanners write the slices of a series with no extension, for example `I10` and `I20`, and Siemens writes `.IMA`. The harness takes only `.dcm` files as slices. Thus such a folder is a plain folder of files, the app cannot open its series, and nothing says why.

## What Changes

- The files `.ima`, and the files with no extension, can be the slices of a series.
- The proof stays: the `DICM` mark and one series in the first bytes of at most four files of the folder.
- A folder with two or more `.dcm` files stays as today: only these are its slices.
- A dataset below a series keeps its item when the slices do not read.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `project-items`: the names of the slices of a series.

## Impact

- `harness/src/input-scan/datasets.ts` and `harness/src/tasks/stored-listing.ts`. A drive gets the new items at its next listing. No migration, no contract change.

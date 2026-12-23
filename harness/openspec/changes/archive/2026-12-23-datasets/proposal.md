# Proposal

## Why

A Zarr store, a 10x folder, and a DICOM series are many files that are one thing. The harness records such a dataset of a drive as one item, and an agent sees one entry. A person still sees a folder with hundreds of files, and a step that writes a store gives one item, one card row, and one line of its file list for each chunk.

## What Changes

- **A dataset that a step writes is one item.** The registry of the host and the provenance keep each file.
- **A host can read which folders are datasets.** `queryDatasets` takes a list of paths of an analysis or an index root, and it gives the kind, the count of the files, the size, and whether the folder holds other files.
- A member of a dataset of a step has the origin of the step.
- The outputs of a step in the run stream hold one entry for a dataset, with the path of its folder and the size of its files.
- An agent can show a dataset with `show_file`, by the path of its folder.
- **BREAKING for an embedder that uploads by the items of a step:** a member of a dataset has no item, thus `queryUnsyncedStepArtifacts` does not give it. Such an embedder must upload from the files of the step directory.

## Capabilities

### Modified Capabilities

- `project-items`: the dataset of a step, and the read of the datasets for a host.
- `artifact-manifest`: the registration of a step with datasets, and the origin of a member.
- `report-snapshot`: the pin holds the files of the steps, and no dataset.

## Impact

- Harness: `state/items.ts` with one migration, `execution/artifact-registration.ts`, `execution/post-step-pipeline.ts`, `execution/artifact-metadata.ts`, `tools/workspace/show-file.ts`.
- The managed host: its upload must not select files by the items of a step. Its new uploader reads the step directory, and the two land in one release.
- The local server and the web clients: a folder entry gets the facts of its dataset.

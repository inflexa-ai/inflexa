# Proposal

## Why

The harness knows which folders are one dataset: a Zarr store, a 10x folder, a DICOM series. The local GUI shows such a folder as a folder with hundreds of files, because the server does not say it.

## What Changes

- An entry of the folder list, of the name search, and of the places has `dataset`: the kind, the count of the files, the size, and whether the folder holds other files. It is `null` for each other entry.
- An entry of the artifact list has the same field.
- **BREAKING for a client that refuses an unknown field:** the local GUI changes in the same release.

## Impact

- `cli/src/api/fs.ts`, `cli/src/api/artifacts.ts`, `cli/src/server/routes/fs.ts`, `cli/src/server/routes/artifacts.ts`.

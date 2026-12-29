# Proposal

## Why

The data reader opens the matrix folder of 10x as one file of cells, and its contract wants the three files of the folder in one grant. The local server gives a grant for one file only and refuses each folder. Thus the app shows such a folder as three files, with no map and no gene.

## What Changes

- `POST /api/v1/reader/grants` takes the path of a 10x folder, and the grant opens its three files, the matrix first.
- Each of the three files needs the same right as a file on its own.
- The version of the grant covers the three files.
- Each other folder stays refused. The form of the request and of the answer stays the same.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `data-reader`: a grant for the folder of a 10x matrix.

## Impact

- `cli/src/server/routes/reader.ts` and `cli/src/server/data_reader.ts`.
- `harness/src/input-scan/datasets.ts` exports its rule for the three files. Its behavior does not change.
- The app sends the path of the folder in place of the path of a file.

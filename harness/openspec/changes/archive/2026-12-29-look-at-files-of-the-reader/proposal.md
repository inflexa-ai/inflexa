## Why

A person asks "Is this staining real?" about an open slide, and the agent cannot see it. `look` draws only the chart of a table and a picture of a run. For an image with channels, a scan, and a map of cells, it says that only the app draws them.

## What Changes

- The data reader gets two reads, `picture` and `slice`. Each one gives a PNG of a bounded size, thus no tile and no voxel leaves the reader.
- `look` draws an image, a slide, a slice of a scan, and a map of cells when the host has a data reader. A map of cells takes the chart code of a table.
- The port to the data reader gives the bytes of a read with their type. An answer of another type is no answer, also with the status of an error.
- The colors of the channels move into the contracts, thus a person and the agent see one picture.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `chart-look`: `look` draws the files that the data reader opens.
- `data-reader-images`: the read `picture`.
- `data-reader-volumes`: the read `slice`.

## Impact

- `images/data-reader`, `harness/src/tools/display`, `harness/src/workspace/data-reader.ts`.
- A host hands over the status, the `Content-Type`, and the bytes of an answer as they came. A host that drops the `Content-Type` gets no answer, thus it changes together with the harness.
- An older data reader refuses the new reads, and `look` then says that it did not see the file.

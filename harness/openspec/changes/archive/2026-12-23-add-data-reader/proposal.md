# Proposal

## Why

A browser that opens a large scientific file directly sends many small reads over a slow link. The map of 1,000,000 cells from an H5AD file takes 7 to 8 seconds that way, and one gene can need the whole file. For many formats of instruments a browser has no reader at all. A small service beside the data makes the same reads there, and sends only the part that a viewer draws.

## What Changes

- New image `images/data-reader/`: a Python service that answers bounded reads of a file. This change reads files of cells: H5AD, H5MU, Loom, and 10x HDF5. It gives the facts, one map, one column, one feature, a search for a feature, and the cells of a region.
- The reader takes a grant that a host signs. It holds no key of a storage and no secret of the host.
- Each read runs in its own locked process, with limits for time, memory, and bytes.
- Each read writes one log line with its numbers. These lines are the metrics.
- New workflow for the folder: lint, types, tests in the container, and the image build. Nothing publishes the image yet.
- A development command starts the reader on a laptop with a folder of files.

The design covers each format that a browser cannot read alone, also the ones of vendors, and gives their order. Each step after this one is its own change.

Nothing uses the reader after this change. R files, images, mass spectrometry, the start from the CLI, and the publication of the image are later changes.

## Capabilities

### New Capabilities

- `data-reader-cells`: the reads of a file of cells, their answer, the sample, the region, and the bounds
- `data-reader-access`: the grant, the isolation of a hostile file, and the log line of a read

### Modified Capabilities

None.

## Impact

- New code in `images/data-reader/`, one new workflow, and one entry each for Python and for the base image in `.github/dependabot.yml`.
- New dependencies, only in the new image: `h5py`, `numpy`, `aiohttp`, `PyJWT` with `cryptography`, `pyseccomp`, and `yarl`, which `aiohttp` has already and which keeps a signed address as it is.
- No change to the harness, the CLI, the sandbox images, or a release.

# Proposal

## Why

The page of the results has a filter for data files. The server gives no kind for some formats of single cells, slides, genome tracks, and databases, thus the filter does not list them. It reads `bb`, the extension of a bigBed file, as Clojure code.

## What Changes

- `h5mu`, `h5seurat`, `svs`, `narrowpeak`, `broadpeak`, `bigbed`, `bb`, `arrow`, `gmt`, `sqlite`, and `db` have the kind `data` and the language `text`. The pages give these files the same kind.
- A Babashka script with the extension `bb` is now `data`, with no highlight.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `local-server`: the map from a file to its kind.

## Impact

- `src/modules/fs/file_kind.ts`. `API_VERSION` stays: `data` is a kind of today.

# Proposal

## Why

A file can move from drive to drive some times before a look or a read sees it. The host makes a new key at each such move, and it named only the last key before. Thus the regions of an older key were lost, for example when a file went to another drive and came back.

## What Changes

- A host gives the list of the previous keys of a file, the newest first, at most 16.
- A read of the regions, a new region, and the limit take each key of the file.
- A look joins each previous key: the regions, the outputs, the findings, and the open tabs. The note of the item at the new path stays when that item has the key of the file or no key. Else the note comes from the newest previous key that has one.
- **BREAKING** for a host: `previousKey` (a text or null) is now `previousKeys` (a list) in `ListedFile`, in the answer of `fileKeyOf`, and in `RegionFile`. No release has the old form.

## Capabilities

### Modified Capabilities

- `file-key`: a list of previous keys.
- `file-regions`: the regions of each key of a file.

## Impact

- `harness/src/workspace/`, `harness/src/tasks/key-moves.ts`, `harness/src/state/file-moves.ts`, `harness/src/state/file-regions.ts`, and `harness/src/tools/workspace/file-regions.ts`. No migration.

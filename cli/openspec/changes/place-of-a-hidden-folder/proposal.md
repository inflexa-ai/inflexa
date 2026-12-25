# Proposal

## Why

The folder of an analysis can also be a folder of the Local files. Then its workspace `.inflexa` is below a folder item, and the server marks each result as a source (`isSource`). The file picker shows the badge "Input" on the runs and the reports. The pass of the source leaves each hidden folder out, thus these files are not in the source.

## What Changes

- A path below a folder item with a hidden segment has no place in the Local files. The metadata files of a Zarr store keep their place, as in the pass.
- `isSource` is false for the workspace of an analysis inside a folder item.
- The file search gives a Zarr store as one entry, as the list does. Before, a search showed the internal folders of the store.
- A link of an agent that ends in a hidden folder of a source gets the refusal `outside_project`.

## Capabilities

### Modified Capabilities

- `local-server`: `isSource` of the folder list, the rule for the links of an analysis, and the file search.

## Impact

- `cli/src/modules/project/project.ts`, `cli/src/modules/staging/pass.ts`, `cli/src/lib/source_entry.ts`, `cli/src/modules/fs/walk_child.ts`.
- `API_VERSION` stays, because no request value and no response shape changes.

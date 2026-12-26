# Proposal

## Why

A person draws a region on an image, a scan, or a map of cells, and it goes with the tab. Nobody else sees it, and an agent gets it only as the view of one message.

## What Changes

- A region of a file has a name, and the harness keeps it for a project: its place on an image, a volume, or a map of cells, its corners, and who drew it.
- An agent reads the regions of a file. In a chat, it draws one when the person asks for it, with the right of that person.
- A view holds a free shape on an image, a shape and its layers on a volume, a range of cells of a notebook, and which saved region is selected.
- **BREAKING** for a host: `assembleCoreRuntime` needs `canMakeRegion`.

## Capabilities

### New Capabilities

- `file-regions`: the named regions of a file, the key, the limit, the author, and the two tools.

### Modified Capabilities

- `workbench-view`: the shapes and the saved region in a view, and the place in a notebook.

## Impact

- `harness/src/contracts/` (`file-regions.ts`, `view.ts`, the parts of a chat), `harness/src/state/` with one migration, `harness/src/tools/workspace/`, `harness/src/workspace/project-view.ts`, `harness/src/runtime/assemble.ts`.
- `cli/`: its composition root gives `canMakeRegion`.

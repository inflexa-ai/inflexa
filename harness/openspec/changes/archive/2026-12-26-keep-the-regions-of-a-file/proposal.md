# Proposal

## Why

A person draws a region on an image, a scan, or a map of cells, and it goes with the tab. Nobody else sees it, and an agent gets it only as the view of one message.

A file that moves also loses what the harness knows about it, because the path is its only name.

## What Changes

- A host gives the key of a file, which stays the same when the file moves. The regions hang on it.
- A look at a drive finds a known key at a new path. It moves the record, the note, the files of the findings, and the open tabs.
- A region of a file has a name, and the harness keeps it for a project: its place on an image, a volume, or a map of cells, its corners, and who drew it.
- An agent reads the regions of a file. In a chat, it draws one when the person asks for it, with the right of that person.
- A view holds a free shape on an image, a shape and its layers on a volume, a range of cells of a notebook, and which saved region is selected.
- **BREAKING** for a host: `assembleCoreRuntime` needs `canMakeRegion`, `HostFiles` needs `fileKeyOf`, and each listed file needs `fileKey` and `previousKey`.

## Capabilities

### New Capabilities

- `file-key`: which file it is, and the look that follows it.
- `file-regions`: the named regions of a file, the limit, the author, and the two tools.

### Modified Capabilities

- `workbench-view`: the shapes and the saved region in a view, and the place in a notebook.
- `workbench-state`: a look changes the paths of the open tabs.
- `host-hooks`: the question for the right of the person.
- `tool-call-values`: what the two tools show in a chat.
- `artifact-manifest`: `file_id` is the key of the file, and `updateFileIds` goes.
- `project-items`: a new key of a file is a difference too.

## Impact

- `harness/src/contracts/` (`file-regions.ts`, `view.ts`, the parts of a chat), `harness/src/state/` with one migration, `harness/src/tools/workspace/`, `harness/src/workspace/` (`host-files.ts`, `disk-files.ts`), `harness/src/tasks/`, `harness/src/runtime/assemble.ts`.
- `cli/`: its composition root gives `canMakeRegion`, `findKeys`, and `makeKey`.

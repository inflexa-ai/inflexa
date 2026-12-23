# Proposal

## Why

A person asks "show me the sample sheet" or "show me what you downloaded", and the agent cannot show the file. The agent can read each file of the project, but `show_file` refuses each path under `/project/`. Since downloads became files of the project, this occurs often.

The file card also loses its marker. The tool puts `fromAnalysis` on a file of another analysis, but the schema of the card does not know the field. Thus the check of each frame drops it, and so does the read of a stored message. A client then opens the path in the wrong analysis.

## What Changes

- `show_file` takes each file and each folder that the session can read: of its own analysis, of another analysis of the project, and of the project (`/project/{indexRootId}/...`).
- An entry of a project file holds that canonical path, and no marker.
- The root of an analysis or of a drive is refused, because it is no file and no dataset.
- The schema of the file card keeps `fromAnalysis`. A field of the entry that the schema does not have is a compile error.
- Two files of different analyses with one relative path count as different files when a later card of a message takes a file from an earlier card.
- The doc of `DownloadFolder.hostPath` states the condition that the landing of a download relies on: the folder is not below a writable mount of a sandbox.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `display-cards`: which paths a file card can hold, and that its marker survives the wire and a reload.

## Impact

- Harness: `tools/workspace/show-file.ts`, `contracts/chat-parts.ts`, `contracts/schemas/chat-parts.ts`, `contracts/repeated-cards.ts`, `memory/card-builders.ts`, `downloads/port.ts` (doc only).
- CLI: no change of behavior is necessary. Its resolve route decides `/project/...` through `ReadAccess` and opens the original file of the person already. It takes the name of a file from the shared function.
- Web clients: they read `path` of a card as a path of the open analysis, and they ignore `fromAnalysis`. They must resolve `/project/{indexRootId}/...` in the drive, and a marked path in its analysis. Until then, a card of such a file shows as absent.
- Cortex: it passes the part through, and it needs no change.
- Charts: `draw_chart` still reads a CSV of the analysis only. That is another change.

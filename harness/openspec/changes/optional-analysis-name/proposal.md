## Why

A file card names the analysis that made a file with its id and its name. The id is sufficient to open the file. Thus the name becomes optional, and a host can give only the id. The shown results of the search and of the listings use the id in the same way.

## What Changes

- The name in `fromAnalysis` of a file card is optional. A host can give only the id.
- The shown results of `workspace_search`, `list_files`, and `file_stat` name another analysis by its id only.
- The model reads the same results as before, and `show_file` still gives the name.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `display-cards`: a card with the id only is valid.
- `project-read-view`: the shown result of the three tools holds the id only.

## Impact

- `src/contracts/chat-parts.ts` and `src/contracts/schemas/chat-parts.ts`: the name of `FileReferenceEntry.fromAnalysis` becomes optional. A client that reads the name must take a card with none.
- `src/tools/workspace/`: the view of the three tools.

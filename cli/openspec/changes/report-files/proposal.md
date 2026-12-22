# Proposal

## Why

The harness gives a report as one value, the report view, and it opens no browser (harness change `report-view`, inflexa#1123). Thus the CLI needs no browser container, no page route, and no page grants. A person at the terminal still needs the report as a file.

## What Changes

- **A route gives the view.** `GET {A}/report-sessions/{threadId}/view` gives the report view of the last finished draft for a web client.
- **A route writes a file.** `POST {A}/report-sessions/{threadId}/export` writes the recorded report as one HTML file with no script, or as one Word file. The draft is a separate choice. A PDF is the print of the HTML file.
- **A command exports a report.** `inflexa report export <analysis>` calls that route.
- **BREAKING** "Open report page" opens the HTML file, not a page of the server. The file has no sort, no filter, no hover values, and no chart download.
- **BREAKING** These go: the route `/report-sessions/...`, the route `{A}/report-sessions/{threadId}/access`, the page grants, the `Origin: null` exception, and the browser container with its image.
- The binary embeds the fonts and the picture library of a report in place of the page assets.
- A preview record of the provenance has no page path.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `report-session-navigation`: the palette command opens the HTML file, and a command exports a report.
- `local-server`: the view route and the export route. The page route, the grants, and the access route go.
- `harness-runtime`: the asset lookup. The browser container and the page publisher go.
- `content-assets`: the report assets in place of the page assets.
- `prov-run-events`: the preview event has no page path.

## Impact

- Code: `src/server/`, `src/api/`, `src/client/`, `src/tui/commands.tsx`, `src/cli/index.ts`, `src/modules/harness/`, `scripts/build.ts`, and `prov-kernel/src/`.
- A web client that opened the served page reads the view and renders it.
- Dependencies: the release of `@inflexa-ai/harness` and of `@inflexa-ai/prov-kernel` with these changes.

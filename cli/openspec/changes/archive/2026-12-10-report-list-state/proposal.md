# Proposal

## Why

Flamme adds a Reports tab, and the tab must list each report of an analysis with the state of its page in one request (issue #1004). The Results list of Flamme reads `GET {A}/artifacts`. A file that a session wrote outside a run must show there with the session that wrote it.

## What Changes

- `GET {A}/threads` gives `reportPage` for each thread: `null` for a thread that is not a report, else the state `none`, `draft`, or `recorded`, with the version id and its time.
- `GET {A}/artifacts` gives `ownerKind` (`run`, `thread`, or `analysis`) and `threadId` for each item, as the artifact list of Nexus does. A file of a session has the role `step_output` and no run, thus `role=step_output` gives the run files and the session files.
- The harness change `report-list-state` gives both values. The cli maps them to the wire.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `local-server`: the thread list carries the page state of each report, and the artifact list carries the session of a file outside a run.

## Impact

- Code: `src/api/conversation.ts`, `src/api/artifacts.ts`, `src/server/routes/conversation.ts`, and the type of the thread list in `src/tui/commands.tsx`.
- The cli needs the harness change of the same name, through the working-copy link in CI and a harness release for the npm pin.

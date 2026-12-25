# Proposal

## Why

Two routes of the local server have no caller in the terminal, in the commands, and in Flamme. Each one keeps functions and tests that nothing uses.

## What Changes

- `POST {T}/retract` goes, with the functions that remove the last turn of a thread. The terminal takes back a message that waits with `DELETE {T}/inbox/:messageId`, and that stays.
- `GET /api/v1/projects/:projectId/sources/:sourceId` goes. The answer of a refresh gives the same view.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `project-sources`: the routes of the Local files.
- `local-server`: the list of the routes, and the example of a write with no time limit.

## Impact

- `cli/src/server/routes/`, `cli/src/api/`, and `cli/src/modules/harness/turn.ts`.
- `API_VERSION` stays, because no client calls the two routes and no other shape changes.
- No new dependency.

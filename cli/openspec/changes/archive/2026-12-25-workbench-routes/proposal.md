# Proposal

## Why

The workbench of an analysis holds tabs, a compare pair, and the view of each file. The page loses them at a reload, because nothing keeps them. The harness gets a store for this state. The local server must give it to the page.

## What Changes

- `GET {A}/workbench` gives the kept state of the workbench with its revision.
- `PUT {A}/workbench` writes a new state over the revision that the page read, and refuses a stale revision, thus two windows cannot remove the work of each other.
- A new error code `stale_revision` (409), whose body also has the current `revision`.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `local-server`: the two routes of the workbench state.

## Impact

- New: `cli/src/api/workbench.ts`, `cli/src/server/routes/workbench.ts`.
- Changed: `cli/src/server/app.ts`, `cli/src/api/common.ts`.
- The store, its limit, and the purge with the analysis are in the harness. The routes need the harness version that has them.
- `API_VERSION` stays, because the routes are new and no shape changes.
- No new dependency.

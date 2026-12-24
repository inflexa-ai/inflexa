# Proposal

## Why

The search of the harness names the index roots that it read by name and path only, because their host permits no extract. The contract of the search gives `namesOnly` in each answer, and one client reads the answer of each host.

## What Changes

- **BREAKING** (wire): the answer of `GET /api/v1/projects/:projectId/files/search` has the field `namesOnly`. The local app protects no index root, thus the list is empty.
- `API_VERSION` goes to 15.

## Capabilities

### Modified Capabilities

- `local-server`: the answer of the search of the files of a project.

## Impact

- `cli/src/api/file_search.ts`, `cli/src/api/server.ts`, and `cli/src/server/routes/file_search.ts`.
- `cli/src/modules/project/project.ts` gives the values that the project view needs: no index root and no output is protected.

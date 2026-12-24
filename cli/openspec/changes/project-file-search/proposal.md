# Proposal

## Why

A person looks for a file of a project: an output of an analysis, or a file of the Local files. The harness can search them by the words of a text (`searchReadableFiles`), and the local server has no route for it.

## What Changes

- New route `GET /api/v1/projects/:projectId/files/search`, with `by=words`. The answer is `{hits, unread, nextCursor}`.
- Each hit gives the absolute path of its file, thus a client can read it with `GET /api/v1/fs/read`.

## Capabilities

### Modified Capabilities

- `local-server`: the search of the files of a project.

## Impact

- `cli/src/server/routes/file_search.ts` (new) and `cli/src/api/file_search.ts` (new).
- `cli/src/db/primary_query.ts` maps some record paths to their items in one statement.
- `API_VERSION` stays, because the route is new and no answer of an old route changes.

# Proposal

## Why

The search of a project finds a file only by the words of its name, its path, its columns, or its note. A person who does not know the words of a file does not find it. The harness can also search by meaning, and the local server does not give that search to a client.

## What Changes

- `GET /api/v1/projects/:projectId/files/search` takes `by=meaning`. It gives the files whose note is near the text in meaning, and that no word of the text found. The form of the answer stays.
- New error code `embedding_unavailable`, with the status 503.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `local-server`: the search of the files of a project.

## Impact

- `src/server/routes/file_search.ts` and `src/api/common.ts`.
- `src/modules/harness/runtime.ts` gives the embedder on the runtime handle.
- `API_VERSION` stays. `by=meaning` was a 400 before, and no answer of `by=words` changes.

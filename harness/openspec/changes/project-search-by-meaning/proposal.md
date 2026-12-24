# Proposal

## Why

A person searches a project by meaning with no analysis open. The harness cannot embed that search: `embed` takes only the session of an analysis or of an index root. The search also always gives the nearest notes, thus a text that fits nothing gives a full page of weak hits. And a hit names its analysis, but not its index root, thus a host reads that name a second time.

## What Changes

- `EmbeddingProvider.embed` and the hook `resolveRequestHeaders` take the session of a project. **BREAKING** for a host whose hook reads `scope`: the scope can be `{ kind: "project", projectId }`.
- An embedding provider can give `minSimilarity`, the lowest cosine similarity of a hit by meaning. The value belongs to the model.
- A search by meaning gives no hit below that value. For a model with no value, it gives at most 5 hits by meaning. **BREAKING:** a caller gives `minSimilarity` beside `vector`.
- Each hit gives `ownerName`, the name of its analysis or of its index root.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `harness-providers`: the session of an embedding, and the lowest similarity of a provider.
- `host-hooks`: the scope that the headers hook gets.
- `project-file-index`: the weak hits by meaning, and the name of the owner of a hit.
- `project-read-view`: which operations take the scope of a project.

## Impact

- **Code:** `auth/types.ts`, `providers/embedding.ts`, `providers/ai-sdk.ts`, `providers/request-headers.ts`, `providers/types.ts`, `state/file-search.ts`, `workspace/file-search.ts`, `workspace/project-view.ts`, `tools/workspace/workspace-search.ts`, `index.ts`.
- **Database:** no migration. The statement of the search changes.
- **Agents:** `workspace_search` calls the same function, thus it also gives no weak hit.
- **Hosts:** a host with an attribution hook resolves the payer of a project. The CLI gives the value of its local model (the change `project-search-by-meaning` of the CLI).

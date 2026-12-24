# Proposal

## Why

A project can hold an old approach in one analysis and the current work in another one. A search in the current analysis orders equal matches by their path only. Thus a table of the old approach can come before the table of the current work, and an agent takes the first one.

## What Changes

- In a session of an analysis, a file of another analysis comes after each file of the own analysis and of the drives whose words are in an equally good place.
- Nothing disappears: the hit keeps its mark, and a better place still wins.
- The hits by meaning keep their order.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `project-file-index`: the order of the hits by words.

## Impact

- Harness: `state/file-search.ts` and `workspace/file-search.ts`. No migration, and no change of a cursor.
- Hosts: `FileSearchReach` needs `ownAnalysisId`. A host that calls `searchReadableFiles` changes nothing.
- CLI: a search in an analysis gives the new order. The search of a project has no own analysis, thus its order stays.

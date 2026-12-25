# Proposal

## Why

A search by meaning waits at most 20 s for the embedding of its text. After that, the request of the embedding still runs, and each new search adds one more. The embedder now takes an abort signal.

## What Changes

- A search by meaning ends the request of its embedding when the wait ends.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `local-server`: the refusal of a search with no embedding.

## Impact

- `src/server/routes/file_search.ts`.

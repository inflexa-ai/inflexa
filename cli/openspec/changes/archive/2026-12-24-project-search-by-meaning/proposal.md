# Proposal

## Why

The search of the harness drops the weak hits by meaning when the embedding provider gives the lowest similarity of its model. Without that value, a search with the built-in local model gives 5 hits for a text that fits nothing.

## What Changes

- The provider of the built-in model `bge-small-en-v1.5` gives `minSimilarity`, with the measured value 0.62. The provider of a custom GGUF gives none.
- The local provider takes the session of a project, as the harness provider does.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `local-embeddings`: the lowest similarity of the built-in model.

## Impact

- **Code:** `modules/embedding/local-provider.ts`.
- The measurement is in the design of the harness change `project-search-by-meaning`.

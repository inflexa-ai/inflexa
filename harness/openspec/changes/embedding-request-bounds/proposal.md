# Proposal

## Why

Each embedding of the harness is one request to an endpoint that the host configures. The request must have clear bounds: where it goes, how much it reads, when it ends, and what a correct answer is.

## What Changes

- The provider sends a request to the configured endpoint only, and it reads at most 32 MiB of an answer.
- `embed` takes an optional abort signal. The search tool of the agent gives the signal of its call.
- An answer that is not one vector of the declared width for each text is an error. The error carries the width of the vectors.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `harness-providers`: the bounds of the request of an embedding, and the check of its answer.

## Impact

- `src/providers/embedding.ts`, `src/providers/types.ts`, `src/providers/errors.ts`, and `src/tools/workspace/workspace-search.ts`.
- A host whose endpoint answers with a redirect must configure the target of it.
- A host that declares a width that its model does not give gets an error at the first embedding.
- The CLI measures the width of a model in its setup and at its boot. It reads the width from the error.

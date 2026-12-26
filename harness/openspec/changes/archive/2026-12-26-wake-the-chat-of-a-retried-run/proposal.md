## Why

When a person retries the paused run of another person, the chat of the first person gets the item `run.failed`, but no turn starts. The chat stays silent until its next message or the next start of the host. The end of the run runs in a step, and DBOS refuses the start of a workflow in a step.

## What Changes

- The workflow that ends a retried run wakes the subscribed chats after its step.
- A stop and the end of a dead run wake the chats outside each DBOS context, thus the caller can be a step.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `run-cancellation`: each end of a run from outside its body wakes the chats that follow the run.

## Impact

- `src/execution/run-canceler.ts`, `src/execution/end-retried-run.ts`, and one line of `src/runtime/assemble.ts`. A host changes nothing.

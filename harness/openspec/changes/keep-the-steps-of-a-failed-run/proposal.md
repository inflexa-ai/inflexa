## Why

A retry of a `partial`, `canceled`, or paused run keeps the completed steps of that run. A retry of a `failed` run throws the same work away and pays for each step again. The status of the run says nothing about the state of a completed step: its files are registered and its summary exists, whatever ended the run later.

A client also cannot tell a person what a retry keeps. The nearest field, `doneSteps`, counts the synthesis, which a retry always runs again.

## What Changes

- A retry of a `failed` run reuses each completed step of its source run, by the rule that a `partial` run has today.
- A new read of the harness gives, for each run of a list, the count of the plan steps that a retry of the run keeps.
- The local server gives this count as `retryKeepsSteps` on each run of the list and on the detail of a run (change of the same name in `cli/openspec`).

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `run-retry`: a `failed` source run gives its completed steps, and a host can read the count of the steps that a retry keeps.

## Impact

- `src/app/retry-run.ts`: the exception for a `failed` run goes.
- `src/state/step-executions.ts`: the new read, exported from the package root and from `state/index.ts`.
- A host that lists runs can add the count to its rows. Nothing that a host uses today changes its shape.
- A client text that says that the retry of a failed run starts from the beginning is no longer true.

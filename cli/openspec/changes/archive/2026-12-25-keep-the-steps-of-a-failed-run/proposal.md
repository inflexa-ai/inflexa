## Why

A person who sees the retry of a run cannot tell what it keeps. `doneSteps` is one too high when the synthesis completed, and it says nothing about a run that no retry accepts.

## What Changes

- Each run of `GET {A}/runs` and the run of `GET {A}/run/:runId` carry `retryKeepsSteps`: the count of the plan steps that a retry of the run keeps, or `null` when no retry accepts the run.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `local-server`: the run summary gives the count of the steps that a retry keeps.

## Impact

- `src/api/runs.ts` and `src/server/routes/runs.ts`.
- It needs `countStepsKeptByRetry` of the harness, from the change of the same name in `harness/openspec`.

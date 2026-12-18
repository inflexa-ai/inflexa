# Proposal

## Why

A failure of only the synthesis forces the run status to `failed`, even when each compute step completed. A reader then sees a compute failure, and a retry of the whole plan runs the completed compute again.

## What Changes

- A run agent that fails after the end of the steps (the synthesis turn) keeps the compute-derived run status: `completed` or `partial`. The synthesis outcome `failed`, its reason, the `synthesis` step row, the `synthesis` entry of the DAG snapshot, and a note on `data-run-completed` carry the failure.
- Such a run closes its charge with `ok`, revokes its authorization as completed, reports to the subscribed threads with the no-synthesis text, and its workflow does not throw.
- A run agent that fails before the end of the steps still ends the run `failed`, with `run.failed` and a throw. Its failure cut the compute.
- A run that recorded the end of its steps before this change keeps the old behavior. Its recorded result of that step has no failure mark, and the body reads that absence as the old rule.
- No retry of the synthesis only. That is a later change.

## Capabilities

### New Capabilities

### Modified Capabilities
- `workflow-failure-lifecycle`: a synthesis failure keeps the compute-derived status. Only a run agent failure before the end of the steps forces `failed`.
- `run-agent`: a failed run agent ends the run `failed` only before the end of the steps.
- `run-synthesis-outcome`: the outcome `failed` no longer fails the run by itself.

## Impact

- `src/workflows/execute-analysis.ts`: the body and `collectAndComplete`.
- Embedders: a run with `synthesis_status = failed` can now have `status = completed` or `partial`. A consumer that read `failed` as "the synthesis failed" must read `synthesis_status`. `isRetryableRunStatus` refuses a `completed` run, thus a retry of a run whose only failure is the synthesis is refused. A `partial` run stays retryable.

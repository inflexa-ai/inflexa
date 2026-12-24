## Why

A failure of the host in one tool call cuts the reply at once. The loop does not wait for the calls that run beside it. A call that ends after the cut loses its call record, and the model reads that the call did not run. Thus the provenance of its work is lost, and the model can do the work two times.

## What Changes

- After a cut, the loop waits until each call that started ended. Then it gives the records and the results, and the work pauses.
- After an abort of the caller, the loop waits for at most 5 seconds.
- A call that started and gave no result reads as stopped, not as not run.
- A failure of the host wins over the `AbortError` of a call that its abort stopped, also on a replay.

## Capabilities

### Modified Capabilities

- `harness-agent-loop`: the call records and the results of a cut reply.

## Impact

`src/loop/run-loop.ts`, `src/loop/tool-adapter.ts`, and `src/memory/tool-call-integrity.ts`. No contract of an embedder changes.

## Why

A storage of the host that does not answer for some seconds at the end of a run ends the run with an internal error and with no synthesis. Each step completed, and only the read of their summaries failed. Work must wait when a service of the host is down.

## What Changes

- The run waits in place while the host reports an outage for a read of the summaries, by the rule of each other outage of the host. This holds at the end of the steps and at the start of a step that depends on another step.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `run-retry`: a read of a summary that fails with an outage of the host makes the run wait, a failed fetch with no mark gets about 3.5 minutes of retries, and each other failure keeps its 3 attempts.

## Impact

- `src/workflows/execute-analysis.ts`. No contract of a host changes.

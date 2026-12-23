# Proposal

## Why

The analysis page of the local app gets the same pages as the page of the managed host: the evidence, the timeline, and a retry of a failed run. The harness has the logic, and the local server has no route for it.

## What Changes

- `GET {A}/evidence` gives the evidence view of the memory: the goals, the open questions, the confirmed findings, and the contested pairs.
- `GET {A}/evidence/catching-up` gives the digest of the memory. It holds the goal of the analysis and the count of the new entries after a time.
- `GET {A}/timeline` gives the events of the analysis, newest first, in pages.
- `POST {A}/run/:runId/retry` retries a failed, partial, or canceled run with the same plan, with no model call.

Each body is the body of the managed host, thus the two apps share one form.

## Capabilities

### New Capabilities

None.

### Modified Capabilities
- `local-server`: the routes above, and their place in the groups.

## Impact

- `cli/src/api`, `cli/src/server`, and the handle of the runtime.
- The harness change `analysis-timeline` gives the page of the timeline.
- `API_VERSION` does not change: no body of an old route changes.

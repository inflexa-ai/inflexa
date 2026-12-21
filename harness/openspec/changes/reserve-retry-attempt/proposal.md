## Why

A caller that loses a retry response can start a second billable run by repeating the request after the first run ends.

## What Changes

- **BREAKING** Make `attemptId` a required input to the exported retry API.
- Bind each attempt to its caller scope, request, and one reserved run. Return the original result across concurrent delivery, interrupted dispatch, and terminal replay.
- Add a conflict refusal for a mismatched request, and a pending refusal while a dispatch of the attempt is in progress.

## Capabilities

### New Capabilities

### Modified Capabilities

- `run-retry`: Define the identity and recovery behavior of a retry attempt.

## Impact

The Harness retry API, run reservation, and launch path change. The HTTP host validates the UUID and checks execute access before each call. The success shape stays the same.

## Why

Work that waits for a service of the host can record no pause in some places: a replay after a restart, and the first reads of a run, of a step, and of the run agent. It then shows as active, and a person does not see that it waits, or why. An outage can last for hours.

## What Changes

- After about 1 minute of such a wait, the work shows as `retrying` with the cause `outage`, as a recorded pause does. When the host answers, it is active again. A shorter wait stays quiet.
- A person can try again at once, hold the work, and stop it.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `work-pause`: a long wait in place shows in the list of the work, and a person controls it.

## Impact

- `src/workflows/pause.ts`, the new `src/workflows/wait-in-place.ts`, and `src/state/paused-work.ts`. No migration, and no new operation in the body of a workflow.
- The clients read the list of the work already, thus they show it with no change. The live stream of an open chat gets no part, because a replay can add no write to the stream.

# Proposal

## Why

The timeline of the harness gets the kinds `planApproved`, `runPaused`, and `fileWritten`. A request with no `kinds` gives each kind, thus the answer of the server changes for a client that closes the list.

## What Changes

- `GET {A}/timeline` gives the new kinds, and it accepts each one in `kinds`.
- **BREAKING:** the API version goes from 13 to 14, thus a client of the old list gets a clear refusal.

- The requirement of the thread routes no longer names a number of the API version. It named 12, and the code gave 13.

The terminal UI gets no new view.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `local-server`: the timeline gives the new kinds.

## Impact

- **Code:** `src/api/server.ts` (the version). The route takes its kinds from the harness.
- **Clients:** each client that pins the API version must take 14 and the new kinds.

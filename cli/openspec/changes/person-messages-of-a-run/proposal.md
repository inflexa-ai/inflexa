# Proposal

## Why

The page of a run shows when a person sent a message to guide the run. The harness keeps the mark of each such message. A client of the local server cannot read it.

## What Changes

- `GET {A}/run/:runId` gives `personMessages`: the id of the message, the id of the person, and the time of each message of a person to the run, in the order of time. It gives no text.
- `API_VERSION` goes up, because the body of the route changes.

## Capabilities

### Modified Capabilities

- `local-server`: the run carries the marks of the messages of persons.

## Impact

- `cli/src/api/runs.ts`, `cli/src/api/server.ts`, and `cli/src/server/routes/runs.ts`. The local app gets no new view.

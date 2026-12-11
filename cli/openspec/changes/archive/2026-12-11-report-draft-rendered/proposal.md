# Proposal

## Why

The Reports tab of an app shows the page of a draft report (issue #1017). `GET {A}/threads` gives the state `draft` also for a session that has no page yet, and a request for that page gives 404.

## What Changes

- **BREAKING** (wire): the state `draft` of `reportPage` in `GET {A}/threads` gains `rendered: boolean`. The harness change of the same name gives the value.
- `API_VERSION` goes from 8 to 9, because the shape of an answer changes.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `local-server`: the state `draft` of a report thread in the list carries `rendered`.

## Impact

- Code: `src/api/conversation.ts` and `src/api/server.ts`. The route passes a draft state through, thus it does not change.
- The cli needs the harness change, through the working-copy link in CI and a harness release for the npm pin.

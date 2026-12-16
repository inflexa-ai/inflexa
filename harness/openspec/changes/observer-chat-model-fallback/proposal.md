# Proposal

## Why

An observer model with no setting of the person is the conventional small model of the provider, and the setup does not make sure that the endpoint serves it. If the endpoint does not serve that model, each observer request fails with HTTP 404, the first failed pass stops the compaction of the run, and a long chat grows until the provider refuses the request (issue #1057).

## What Changes

- When an observer or reflector request fails with HTTP 404, the pass sends the same request to the chat model of the run. Each later request of a pass in the same run goes to the chat model.
- The loop logs the fallback one time for each run, at `warn`, with the observer model and the chat model.
- When the request to the chat model fails too, the request fails as it does today.
- Each other failure of the provider that does not pause the turn keeps the current behavior: an observer request fails the pass, and the run compacts no more. A failure that pauses the turn and an error that is not of the provider do not change.
- When the observer uses the chat provider of the run, a 404 fails the request as before.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `conversation-observation-log`: the observer can run on the chat model when the endpoint does not serve the observer model. A 404 of the observer no longer fails the pass.

## Impact

- `harness/src/loop/run-loop.ts`: `passRequest` and `runPass` of the conversation.
- `harness/src/loop/test/compaction.test.ts`: the tests of a failed observer request.
- No embedder change. `ObserverModel` and `CompactionPolicy` keep their shape. No new dependency.

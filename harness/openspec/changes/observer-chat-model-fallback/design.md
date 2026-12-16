# Design

## Context

`passRequest` (`loop/run-loop.ts`) sends each observer and reflector request through `continueLoop` on `CompactionPolicy.observer.provider`. A 404 comes back as a thrown `ProviderError`, and the pass gives `{ kind: "none" }`. `observe` then sets `passesStopped`, and the run compacts no more. A 400 or 413 comes back as a refusal, on a separate path. The conversation holds the chat provider of the run (`runProvider`), which a route move can change.

## Goals / Non-Goals

**Goals:** a pass of a run whose endpoint does not serve the observer model compacts on the chat model.

**Non-Goals:** a check at setup or at boot that the endpoint serves the observer model. A change of the selection of the observer model by the embedder. A fallback for a failure other than 404.

## Decisions

- **The loop owns the fallback.** The conversation has both providers, thus no embedder interface changes. Alternative: an optional fallback observer in `CompactionPolicy`. Rejected, because each embedder gives the same value, the chat provider.
- **The signal is any HTTP 404 that does not pause the turn.** The harness-providers spec keys each classification on the status, never on the text of the provider. A 404 means that the endpoint does not know the model or the path. Both cases get the fallback: when the path is wrong, the chat model fails too, and the outcome is the same as today. Alternative: a match of `model_not_found` in the message. Rejected, because the text is not a contract.
- **One request to the chat model.** The 404 request goes one time to the chat model. When that request fails too, the request fails as it does today: an observer request fails the pass, and a reflector request keeps the log that the pass got.
- **The fallback stays for the run.** A model that the endpoint does not serve does not come back during a run. Thus each later request goes to the chat model at once, and the loop logs one `warn`. The fallback is state of the conversation, the same as `passesStopped`, thus a new run tries the observer model again.
- **The chat model is the current one.** The fallback uses `runProvider` and the model id of the last route move, thus a pass after a move goes to the model that serves the chat.
- **The fallback goes behind `DBOS.patch`.** A turn body records its operations, and a turn that paused can recover after an upgrade. Its record holds no request to the chat model after the 404. Thus a turn from before the change fails the pass as its first run did.
- **No fallback when the observer is the chat provider.** The provider owns the wire model, and the model id of an `ObserverModel` is only a label. Thus the loop compares the provider of the observer with the chat provider of the run. When they are the same provider, a 404 fails the request as before, because a second request to the same destination fails the same way. Two providers that serve the same model get one more request, and it fails the same way.

## Risks / Trade-offs

- [A pass on the chat model costs more than a pass on a small model] → It costs less than a run that grows until the provider refuses it. The `warn` record names the fallback, thus an operator can set an observer model that the endpoint serves.
- [A 404 for a wrong base URL also moves the passes] → The chat model then fails too, and the request fails as before.

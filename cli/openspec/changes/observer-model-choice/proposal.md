# Proposal

## Why

With no choice of the person, the observer runs the conventional small model of the provider, and nothing makes sure that the endpoint serves it (issue #1057). If the endpoint does not serve it, each pass of the observation log fails, the run compacts no more, and a long chat grows until the provider refuses the request. A direct endpoint often serves only the models that the person named.

## What Changes

- Under a direct connection, the observer with no choice runs the chat model. The cli does not guess a small model id. A person who wants a small model sets `models.agents.observer`.
- Under a cliproxy connection, the boot asks the proxy if it serves the small model of the provider. When the answer is a definite "not found", the observer runs the chat model, and the boot logs the change one time. An inconclusive answer keeps the small model.
- No change in the harness. A failed observer request stays a failed pass.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `agent-model-selection`: the default of the observer depends on the mode of the connection, and the boot checks the small model of a proxy.

## Impact

- `cli/src/modules/harness/config.ts`: `savedModelChoice` and `observerFollowsChat`. The setup output, the agent view, and the live switch of the chat model read them.
- `cli/src/modules/harness/runtime.ts`: the boot check, and a `checkModelAccess` entry of `BootSeams`.
- A person with a direct connection and no observer choice gets the chat model for the observer after the upgrade. No config key changes.

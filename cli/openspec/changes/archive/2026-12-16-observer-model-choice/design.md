# Design

## Context

`savedModelChoice` (`modules/harness/config.ts`) is the one rule of the setup gate, the boot, and the agent view. It gives the observer the small model of the provider, else the choice of `conversation` (`observerFollowsChat`). The boot resolves the observer through `createAgentModelResolver` (`modules/harness/runtime.ts`). `checkModelAccess` (`modules/proxy/models.ts`) asks the proxy with the unbilled `count_tokens` route, and it gives `served`, `not_found`, or `inconclusive`.

## Goals / Non-Goals

**Goals:** an observer with no choice runs a model that the endpoint serves, as far as the cli can know at boot.

**Non-Goals:** a fallback at run time, a change in the harness, and a check of a model that the person chose.

## Decisions

- **Direct mode follows the chat model.** `observerFollowsChat` is true for a direct connection with no observer choice. Thus `savedModelChoice`, the setup output, the agent view, and the live switch of the chat model all agree. Alternative: a check of the small model on the direct endpoint. Rejected, because a direct endpoint has no common check route.
- **The proxy check runs where the cli resolves the default.** That is the boot, and a save of Auto for the observer on a live runtime (`PUT /api/v1/agents/observer`). The check reuses `checkModelAccess` through a new `BootSeams` entry, thus the boot test needs no network. Only a definite `not_found` changes the model, the same rule as the election of the chat model.
- **The boot decides once.** The model that the boot gives the observer holds for the process. A later switch of the chat model does not move a proxy observer that the boot moved, because the config still names no observer choice and the small model can come back after a new sign-in. The next boot checks again.

## Risks / Trade-offs

- [A direct user who wants a small observer pays for the chat model] → The setup output names the model of the observer, and `--observer-model` sets one.
- [The boot sends one more proxy request] → It is unbilled, and the timeout of the probes bounds it.

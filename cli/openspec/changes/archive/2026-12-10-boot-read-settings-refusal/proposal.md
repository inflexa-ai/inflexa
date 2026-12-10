# Proposal

## Why

The security review of inflexa#1010 (finding S3) found more settings that a route changes while the server boots: the embedding backend in `PATCH /api/v1/settings`, the model of an agent in `PUT /api/v1/agents/:role`, and the agent of a role in `PUT /api/v1/catalog/roles/:role`. The boot reads the embedding backend and the agent models, thus a change of them during the boot does not reach the boot, or splits it. The boot does not read the role choice. Thus only the first two changes are refused in `starting`, the same as the engine change of inflexa#1009.

The review also found (R8) that `PATCH /api/v1/catalog/agents/:id` writes `enabled` before it checks the prompt: a request that answers 400 still changes the agent.

## What Changes

- While the boot phase is `starting`, these changes answer 409 `conflict` and write no config:
  - `PATCH /api/v1/settings` with `embedding`, beside `runtime` and `postgres`.
  - `PUT /api/v1/agents/:role`. The route reads the phase after the model check, because a boot can start during the check.
- `PUT /api/v1/catalog/roles/:role` saves in `starting`, thus `inflexa agent use` works against a server that boots.
- One helper in `machine.ts` gives the 409 for the two routes.
- `PATCH /api/v1/catalog/agents/:id` runs the checks of each field before its first write. A refused field changes nothing. The service has one `patchAgent` in place of `setAgentEnabled`, `editAgent`, `attach`, and `detach`.

## Capabilities

### New Capabilities

### Modified Capabilities
- `server-setup`: the routes that change a setting that the boot reads refuse in the phase `starting`.
- `agent-model-selection`: the agent model route names the 409 in `starting`.

## Impact

- `cli/src/server/routes/machine.ts`: the settings route and the agent model route read the phase.
- `cli/src/server/routes/customization.ts`: the agent PATCH calls `patchAgent`.
- `cli/src/modules/customization/service.ts`: `patchAgent`.
- No dependency.

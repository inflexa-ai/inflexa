# Proposal

## Why

The setup selects no model for a sign-in (inflexa#1014). The gate of the boot has no model check, thus the boot starts when the connection is saved, and `PUT /api/v1/agents/:role` refuses a choice while it runs. The `utility` agent makes no model call since inflexa#876, but the boot still fails when it has no model.

## What Changes

- The setup gate has the step `models` after `connection`, for each connection type. The boot waits until each agent has a saved choice.
- Auto is an explicit saved choice of an agent: `model: null` in `models.agents.<role>`, in `PUT /api/v1/agents/:role`, and in `GET /api/v1/agents`. It passes the gate, and the agent runs the model that the proxy elects. Only a cliproxy connection has Auto. An install with no saved choice gets the step one time.
- `GET /api/v1/agents` gives the saved choice of each agent in each phase, and tells if Auto is available.
- In the phase `setup_required`, `GET /api/v1/models` starts a proxy that does not run, and waits for its models.
- `PUT /api/v1/setup/connection` takes `model` as an optional field. With no `model`, the listing of the endpoint and a ping of its first model prove the credential, and a new endpoint drops the old choices.
- `inflexa setup` saves Auto for each agent with no choice, where it wrote nothing before.
- **BREAKING** The `utility` agent does not exist: not in `AgentName`, `modelRole`, the config schema, the runtime, the TUI, or the specs. A config file with a `utility` key still loads.
- `API_VERSION` goes to 8.

## Capabilities

### New Capabilities

### Modified Capabilities
- `server-setup`: the gate step `models`, the listing before the boot, and the boot attempt after the last choice.
- `agent-model-selection`: two roles, the choice Auto, and the saved choice in the agent view.
- `harness-runtime`: no utility backend.
- `model-connection`: the optional `model` of a direct write, and the saved Auto of `inflexa setup`.
- `local-server`: the scenario of `inflexa up` names the saved choices.
- `tui-harness-chat`: the dialog of the step `models`.

## Impact

- `cli/src/api/`: `machine.ts`, `customization.ts`, `setup.ts`, `server.ts`.
- `cli/src/server/`: the gate (`setup.ts`), `routes/machine.ts`, `routes/setup_connection.ts`.
- `cli/src/modules/harness/`: `config.ts`, `runtime.ts`, `agent_switch.ts`, `run_deps.ts`. `cli/src/modules/infra/setup.ts`. `cli/src/lib/config.ts`.
- `cli/src/tui/`: `app.tsx`, `commands.tsx`, `hooks/boot.ts`, `layout/sidebar.tsx`.
- A GUI must write a text for the step `models`, and read `saved`, `effort`, and `auto`. No dependency.

# Tasks

## 1. Remove the utility agent

- [x] 1.1 Remove `utility` from the API types, the config schema, the runtime, the setup writes, and the TUI. Test: a config file with a `utility` key loads.

## 2. Auto is a saved choice

- [x] 2.1 Config schema, `savedModelChoice`, the writes, and the boot resolver. Tests: the order of the resolution, Auto over `harness.model`, Auto under a direct connection.
- [x] 2.2 `GET /agents` gives `saved`, `effort`, and `auto`. `PUT /agents/:role` takes `model: null`. Tests for each phase and each refusal.
- [x] 2.3 `inflexa setup` saves Auto for each agent with no choice. Tests: the Auto row, the blank entry, batch, and a saved model that stays.

## 3. The gate step

- [x] 3.1 The step `models` in `SetupStepId` and in the gate, and the boot attempt after the last choice. `API_VERSION` 8.
- [x] 3.2 The listing before the boot starts the proxy and waits for its models.
- [x] 3.3 The optional `model` of `PUT /setup/connection`.
- [x] 3.4 The dialog of the TUI, and the Auto row of the picker.

## 4. Integration

- [x] 4.1 Run the product path on a dev stack: sign-in state, listing, choices, boot attempt. Print the real values.
- [x] 4.2 `bun run typecheck`, `bun run lint`, and the tests of the changed packages pass. `cli/CLAUDE.md` names the step.

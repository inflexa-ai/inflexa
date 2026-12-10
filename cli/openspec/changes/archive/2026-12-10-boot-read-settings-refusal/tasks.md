# Tasks

## 1. The routes that change a setting that the boot reads refuse in `starting`

- [x] 1.1 Write the tests first: in `src/server/routes/test/machine.test.ts`, a `PATCH` of `embedding` in `starting` answers 409, a boot that starts during the host lookup refuses an `embedding`-only change, `PUT /agents/:role` in `starting` answers 409, and a boot that starts during the model check refuses. In `src/cli/test/agent_commands.test.ts`, `inflexa agent use` and `inflexa agent clone --use` work against a server in `starting`. Run them and record the failure output.
- [x] 1.2 Add `bootConflict` to `machine.ts`. The settings route and the agent model route call it. The tests of 1.1 pass.

## 2. The agent PATCH checks each field before its first write

- [x] 2.1 Write the test first in `src/server/routes/test/customization.test.ts`: a `PATCH` with `enabled: false` and a prompt above the limit, or an unknown skill, answers 400, and the agent stays on and keeps its file. A `PATCH` with `enabled` or a prompt that attaches to a draft whose frontmatter does not parse answers 400 and changes nothing. Run it and record the failure output.
- [x] 2.2 Add `patchAgent` to the customization service, and delete `setAgentEnabled`, `editAgent`, `attach`, and `detach`. The route calls `patchAgent`. The test of 2.1 passes.

## 3. The test gaps of the boot errors

- [x] 3.1 In `src/server/test/boot.test.ts`, the `model_api_key_unusable` boot error holds no text of the key, and the engine case covers a probe fault (`engine_not_running`) beside `engine_start_failed`.

## 4. Integration

- [x] 4.1 Run `bun run typecheck`, `bun run lint`, and the tests of the changed files. Each passes.

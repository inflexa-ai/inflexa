# Tasks

## 1. The role

- [x] 1.1 Add `observer` to `models.agents`, `models.efforts`, `AgentName`, `AGENT_NAMES`, and `DEFAULT_AGENT_EFFORTS` (`low`); the observer takes its default in place of `harness.model`. Verify: the config tests for the role, for `harness.model`, and for a file with a `utility` key.
- [x] 1.2 Add the conventional small model next to `conventionalDefault` in `MODEL_FAMILIES` (`src/modules/proxy/models.ts`), and resolve an observer with no choice or Auto to it; a provider with none gives the observer the choice of `conversation`. Verify: the resolver tests for anthropic, for a direct connection, and for `qwen`.

## 2. The runtime

- [x] 2.1 Resolve the observer in the boot, make its swappable provider, add it to the agent switch, and give `observer: { provider, model }` to `assembleCoreRuntime`. Verify: the runtime and agent-switch tests.
- [x] 2.2 Add `Switch observer model` and the sidebar line. Verify: the commands and the sidebar render tests.

## 3. Setup

- [x] 3.1 Keep the observer out of a pin of setup, and out of the stale-pin check unless the user chose its model. Verify: the setup tests.
- [x] 3.2 Take `--observer-model` / `connection.observerModel` in setup, check it as `--model`, and write it with a direct connection. Verify: the setup and setup answer tests.
- [x] 3.3 Give `auto` in each agent view, offer Auto only to an agent that takes it, and show the observer model in setup. Verify: the route, picker, and setup tests.

## 4. Check

- [x] 4.1 Run `bun run typecheck`, `bun run lint`, and the changed test files with the working-copy harness linked (`bun run harness:local`). Verify: all green.

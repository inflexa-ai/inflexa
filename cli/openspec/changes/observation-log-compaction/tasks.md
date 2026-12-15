# Tasks

## 1. The role

- [ ] 1.1 Add `observer` to `models.agents`, `models.efforts`, `AgentName`, `AGENT_NAMES`, and `DEFAULT_AGENT_EFFORTS` (`low`); keep `harness.model` out of the observer choice. Verify: the config tests for the role, for `harness.model`, and for a file with a `utility` key.
- [ ] 1.2 Add the conventional small model next to `conventionalDefault` in `MODEL_FAMILIES` (`src/modules/proxy/models.ts`), and resolve an observer with no choice or Auto to it; none gives `model_required`. Verify: the resolver tests for anthropic, for a direct connection, and for `qwen`.

## 2. The runtime

- [ ] 2.1 Resolve the observer in the boot, make its swappable provider, add it to the agent switch, and give `observer: { provider, model }` to `assembleCoreRuntime`. Verify: the runtime and agent-switch tests.
- [ ] 2.2 Add `Switch observer model` and the sidebar line. Verify: the commands and the sidebar render tests.

## 3. Setup

- [ ] 3.1 Save the small model of the picked provider as the observer choice, also for a pinned model; read an observer answer from the setup answers. Verify: the setup tests.

## 4. Check

- [x] 4.1 Run `bun run typecheck`, `bun run lint`, and the changed test files with the working-copy harness linked (`bun run harness:local`). Verify: all green.

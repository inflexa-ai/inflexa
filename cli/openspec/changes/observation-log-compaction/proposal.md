# Proposal

## Why

The harness compacts a chat thread through an observation log that a small model writes (harness change `observation-log-compaction`, issue #1038). The harness takes the observer model as its own required dep, next to the chat model, and it never reuses the chat model in its place. Thus the cli must give it.

## What Changes

- A model role `observer` beside `conversation` and `sandbox`: `models.agents.observer`, `models.efforts.observer` (default `low`), the agent routes, the `Switch observer model` palette command, and the TUI line.
- The table of the known providers gets a conventional small model next to its conventional default (`claude-haiku-5-5`, `gpt-5-mini`, `gemini-2.5-flash`). An observer with no choice, or with Auto, runs it. It never runs the chat model, and a provider with no small model fails the boot with `model_required` that names `observer`.
- `harness.model` no longer reaches `observer`, because it names a chat model.
- The boot gives the observer provider and model to `assembleCoreRuntime`.
- Setup saves the small model of the picked provider as the observer choice.
- **BREAKING:** a connection whose provider has no small model fails its boot with `model_required` until the user names an observer model.

## Capabilities

### New Capabilities

### Modified Capabilities
- `agent-model-selection`: the role `observer`, its default small model, its runtime wiring, and its setup choice.

## Impact

`src/lib/config.ts`, `src/api/machine.ts`, `src/modules/harness/config.ts`, `src/modules/harness/runtime.ts`, `src/modules/harness/agent_switch.ts`, `src/modules/proxy/models.ts`, `src/modules/infra/setup.ts`, `src/modules/infra/setup_answers.ts`, the agent routes, `src/tui/commands.tsx`, and `src/tui/layout/sidebar.tsx`. The harness pin moves to the release that holds the observation log.

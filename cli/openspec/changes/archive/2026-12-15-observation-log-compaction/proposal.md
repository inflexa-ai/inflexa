# Proposal

## Why

The harness compacts a chat thread through an observation log that a small model writes (harness change `observation-log-compaction`, issue #1038). The harness takes the observer model as its own required dep, next to the chat model, and it never reuses the chat model in its place. Thus the cli must give it.

## What Changes

- A model role `observer` beside `conversation` and `sandbox`: `models.agents.observer`, `models.efforts.observer` (default `low`), the agent routes, the `Switch observer model` palette command, and the TUI line.
- The table of the known providers gets a conventional small model next to its conventional default (`claude-haiku-5-5`, `gpt-5-mini`, `gemini-2.5-flash`). An observer with no choice, or with Auto, runs it. A provider with no small model gives the observer the chat model.
- The boot gives the observer provider and model to `assembleCoreRuntime`.
- A pin of setup reaches only `conversation` and `sandbox`. The stale-pin warning checks only an observer model that the user chose.
- `inflexa setup` takes the observer model as `--observer-model` or `connection.observerModel`, checks it as `--model`, and shows which model the observer uses. Each agent view gives `auto`, and the model picker offers Auto only to an agent that takes it.
- **BREAKING** (wire): `GET /api/v1/agents` gives the role `observer`, and each agent has the required field `auto`. `API_VERSION` goes from 9 to 10, because the shape of an answer changes. Thus a client of version 9, for example Flamme, must update in the same release.

## Capabilities

### New Capabilities

### Modified Capabilities
- `agent-model-selection`: the role `observer`, its default small model, its runtime wiring, and the pin of setup.

## Impact

`src/lib/config.ts`, `src/api/machine.ts`, `src/api/server.ts`, `src/cli/index.ts`, `src/modules/harness/config.ts`, `src/modules/harness/runtime.ts`, `src/modules/harness/agent_switch.ts`, `src/modules/proxy/models.ts`, `src/modules/infra/setup.ts`, `src/modules/infra/setup_answers.ts`, the agent routes, `src/tui/commands.tsx`, `src/tui/app.tsx`, and `src/tui/layout/sidebar.tsx`. The harness pin moves to the release that holds the observation log.

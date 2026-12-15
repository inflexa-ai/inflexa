# Proposal

## Why

The chat compacts with one exchange at a budget of about 150k tokens. Thus each turn before it carries a large context, and a person who returns after the prompt cache expired pays a cache write of that whole context. One summary written under pressure also loses facts, mostly results. A measurement on long chats (issue #1038) showed that an observation log that a small model writes in increments costs much less input and keeps more of the necessary facts.

## What Changes

- **BREAKING (behavior):** the compaction exchange is removed. The loop no longer asks the chat model for memory edits and a summary. A compaction is now a pass: an observer on a small model reads the messages that no pass read, and it appends dated observations with a priority to the observation log of the thread. A reflection pass condenses the log when it passes its budget.
- The loop runs a pass at the start of a turn when the prompt cache of the thread is cold and the unobserved messages are large enough, and before any request whose input passed a hard cap (about 180k tokens).
- The store appends an observation marker with the full log. The view is the head, the latest observation (or older summary) marker, and the messages after it. The store deletes no row. A thread that an older harness compacted keeps its summary marker, and the first pass carries that summary into the log.
- **BREAKING (public type):** `CompactionRules` changes from `{ budget, turnStartBudget? }` to `{ hardCap }`. The conversation deps of `assembleCoreRuntime` get a required `observer`: the provider and the model id of the small model, next to the chat provider and model. No default reuses the chat model.
- The cli gets the model role `observer` next to `conversation` and `sandbox`: a saved choice, an effort, and a swappable provider. Its default is the conventional small model of the provider (Haiku for anthropic), else the chat model.
- The `data-compaction` part and the divider stay the same. A pass emits them with the triggers `turn-start` and `mid-turn`.
- The working memory no longer gets a forced edit step at a compaction. The records after a marker still give its current render.
- The new operations of the turn body go behind a DBOS patch.
- The evals of the conversation agent lose the `compact` path. The four compaction cases test that the observation log keeps the lasting facts.

## Capabilities

### New Capabilities
- `conversation-observation-log`: the observation log of a chat thread: the observer pass and its chunks, the reflection pass, the format of the log, and the model that writes it.

### Modified Capabilities
- `harness-agent-loop`: the loop compacts through a pass of the policy at the turn start and at the hard cap, in place of an exchange in the same conversation.
- `chat-turn`: the policy of a chat turn: the hard cap, the cold-cache decision, the observer model, and the stored rounds of a pass.
- `harness-thread-history`: the view rule takes the latest observation marker as its front, and the divider of an observation marker.
- `ai-sdk-message-storage`: the marker kind `observation`. The harness writes no new exchange message and no new summary marker, and it still reads both.
- `harness-working-memory`: the requirement that a compaction moves the lasting facts into working memory is removed.
- `report-session-agent`: the view of a report turn keeps the seed in front of an observation marker.
- `work-pause`, `conversation-display-storage`, `chat-frame-translation`: the pause covers the requests of a pass, and the examples of an exchange go.

## Impact

- Code: `loop/run-loop.ts`, `loop/compaction.ts`, a new `loop/observation.ts`, `prompts/compaction.ts` (replaced by the observer and reflector prompts), `memory/conversation-view.ts`, `memory/ai-sdk-message-storage.ts`, `app/chat-turn.ts`, `app/chat-turn-workflow.ts`, `agents/conversation-agent.ts`, `agents/report-session-agent.ts`, `runtime/assemble.ts`.
- Public surface: `CompactionRules`, and the required `observer` of the conversation deps. An embedder must give an observer model before it moves its pin. Cortex needs a new env key `OBSERVER_AGENT_MODEL`, beside `ANALYSIS_AGENT_MODEL`.
- cli: the model role `observer` (config, boot, setup, the agent routes, and the model picker). A cli change in `cli/openspec` carries its requirements.
- Evals: `evals/lib/run.ts` and the four compaction cases in `evals/cases/conversation.ts`.
- No schema change. No new dependency.

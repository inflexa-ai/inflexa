# Design

## Context

See proposal.md for the motivation. Today the compaction lives in the loop (`loop/run-loop.ts`, `compact`): a series of requests of the chat agent under a working-memory mask, then a summary marker. The chat turn (`app/chat-turn.ts`) builds the policy from `AgentDefinition.compaction` and the context window of the provider. The view rule (`memory/conversation-view.ts`) starts the view at the latest summary marker, and `loadRecent` and the loop share it. A marker is a synthetic user message whose figures ride in the `cortex` provider namespace.

The turn workflow (`app/chat-turn-workflow.ts`) reads the view in its `chat-turn.prepare` step and runs `runOpenTurn` in its body. Each model call is a DBOS step named `<agentId>.model`.

## Goals / Non-Goals

**Goals:**
- One mechanism for the compaction of a chat thread: the observation log. The exchange code is deleted.
- The context stays append-only between two passes, so that a warm cache keeps its prefix.
- A turn that recovers replays its passes from their steps.

**Non-Goals:**
- Analysis memory, user memory, and the working-memory tool.
- A recall tool for the raw messages that a pass read. The store keeps them, and a later change can add it.
- Buffered observations in the background. A pass runs inline, at a turn start or at the hard cap.

## Decisions

### The log is a marker message, and each marker holds the full log

A pass appends one observation marker: `[Observation Log]` and then the full log. The view rule treats an observation marker like a summary marker: it is the front, and it empties the body. Thus `loadRecent`, the retract, the divider, and the display need no new rule.

Alternative: one marker for each pass with only the new observations, and a view that joins them. It stores less, but the view rule must then join a run of markers and stop at a reflection. The full log in each marker keeps the view rule as it is. The reflection keeps the log near 40k tokens. It does not guarantee a bound: a reflected log over the budget is kept, and the next pass reflects it again. When a log makes the view pass the hard cap, the guard of the loop stops the passes of the run.

### A pass is its own one-request loop on the observer provider

`loop/observation.ts` runs the observer and the reflector with `runLoop` over an agent with no tools, `maxIterations: 1`, its own system prompt (`prompts/observation.ts`), and one synthetic user message that holds the log and the rendered messages. Thus each request is a durable model step (`<agent>-observer.model`, `<agent>-reflector.model`), with the usage recorder, the turn usage, the pause, and the credential of the turn.

The pass gets the provider of the observer and a no-op emit. It gets the credential middleware of the turn, and not the inbox preempt: a message of the user must not join the observer request. Thus the turn transport gets a separate list, `passMiddleware`.

Alternative: `continueLoop` on the chat agent, as the exchange did. It keeps the prefix of the chat, but it pays the chat model for the whole view, which is the cost that the issue removes.

### Rendering and chunks

A small renderer in `loop/observation.ts` turns messages into text: `[user]`, `[assistant]`, `[tool call <name>] <input JSON>`, `[tool result <name>] <text>`, and `[file <media type>]`. It skips reasoning parts and context records. The pass counts each rendered message with `countTokens` and makes chunks of whole messages up to 50,000 tokens. Each chunk is one observer request. The observations of a chunk join the log before the next chunk. The count of 150k tokens took 58 ms in a probe, so the count needs no cache.

### Triggers

- Hard cap: before each task request, the loop compares `lastRequestInputTokens` with the cap, as the budget check did. The cap is `min(declared, floor(0.9 * contextWindow))`. The conversation agent declares 180,000. The declared window of the provider need not change: with a 1M window the cap stays 180,000, and with a 200k window it is 180,000 as well.
- Cold start: `startTurn` runs a pass when the policy marks the turn cold and the unobserved messages hold at least 30,000 estimated tokens. It also runs a pass when the last figure passes the cap.
- Cold is decided in `runOpenTurn`: `startedAtMs - lastActivityAt > ttl`. `lastActivityAt` is `latestTurnAt` of the thread, read in the `chat-turn.prepare` step, thus the checkpoint records it. `startedAtMs` is in the workflow input. The TTL comes from the cache policy of the turn (`1h` for the root loop, `"off"` is always cold).

The thresholds are constants in `loop/compaction.ts`, not options. The issue gives the hard cap. The 30,000-token tail and the 40,000-token reflection budget come from the measured pattern.

### The observer model is a required dep of the runtime

The harness gets the observer as a construction-time dep next to the chat model: the conversation deps of `assembleCoreRuntime` get `observer: { provider: ChatProvider; model: string }`, and `registerChatTurns` passes it to each turn. The model of a thread (`withModel`) moves only the chat provider. No default reuses the chat model, thus an embedder must choose. `CompactionRules` keeps only `hardCap`.

The cli wires a model role `observer` in the shape of its other roles, with the conventional small model of the provider as its default (see the cli change `observation-log-compaction`). Cortex wires it in a later change, with the env key `OBSERVER_AGENT_MODEL` (chart value `observerAgentModel`) beside `ANALYSIS_AGENT_MODEL`.

### Replay and the DBOS patch

A new turn takes `DBOS.patch("observation-log")` in `runOpenTurn` when it runs in a workflow. A workflow that started before the change gets `false`, and it runs with no policy: its recorded steps hold no observer step, and a pass would insert one before a recorded step. Upgrade restriction: a turn workflow that ran an old exchange and then paused across the upgrade cannot replay, because its recorded exchange steps have no code. Its recovery fails, the turn closes as failed, and the stored rows stay. This is accepted: such a turn needs a pause (an outage or a missing credential) after a compaction at the moment of the upgrade. Outside a workflow, the policy is always on.

The date of the observations is the date of `startedAtMs`, thus a replay gives the same text.

### Old threads

A thread whose front is a summary marker keeps it until its first pass. The pass uses the summary text as the current log. A stored exchange stays out of the view, as before. The reader of each old marker and of the exchange mark stays, and the writers go.

### Deletions

- `prompts/compaction.ts`, `COMPACTION_MAX_REQUESTS`, the `compact` exchange of the loop, `markCompactionExchange`, `summaryMarkerMessage`, and the working-memory mask of the policy.
- The `turnStartBudget` and `budget` fields, and the turn-start share of the window.
- The `compact` path of the evals runner. The four compaction cases become observation cases: the runner runs one pass on the history of the case and grades the log.

## Risks / Trade-offs

- [A small model drops a fact that the chat needs] → The observer gets explicit rules for results with exact values and for the last request. The PR gives a measured retention against the old summary. The store keeps each raw row.
- [The view after a cold pass holds no raw message of the last turn] → The last request and the state of the work are high-priority observations. The turn input brings the new user message in its exact words.
- [A pass adds latency at a cold turn start] → It runs only when the tail holds at least 30,000 tokens, on a small model. The `data-compaction` part shows it.
- [An embedder moves its pin without an observer model] → `assembleCoreRuntime` refuses at compile time, because the field is required. The PR names the contract change.
- [A turn in flight at the upgrade] → The patch gives it no policy. A long turn of that kind can pass the window, and it fails as it would with no compaction.

## Migration Plan

No data migration. A release of the harness, then the pin bump of the cli with the observer role in the same PR, then the change of Cortex with `OBSERVER_AGENT_MODEL`. A rollback restores the exchange code. An older reader does not know the kind `observation`, thus it reads such a marker as a plain synthetic message: the rows before it come back into the view, and the old compaction runs at its budget.

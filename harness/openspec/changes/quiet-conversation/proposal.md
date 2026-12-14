# Proposal

## Why

The conversation repeats what the UI shows already. Chats show the `update_working_memory` calls, the run UUIDs, and the step lists of the plan card and the run card. Some ad hoc runs show the request of the user as the title, for example "User request (verbatim): ...". The redesign of the analysis workspace also needs one private conversation for each person in an analysis, and the thread store cannot find it.

## What Changes

- A tool can declare itself quiet. The tool adapter emits no `tool-started` and no `tool-finished` event for a quiet call. Thus the stream of a turn and the stored display hold no frame of it. The call still runs, and the model still reads its result. `update_working_memory` is quiet.
- The ad hoc mode of `execute_analysis` takes a required `title`: a short name of the scientific task. The internal plan and the run use it. The request no longer gives the title.
- The conversation prompt tells the agent not to repeat a card: no run id or plan id, no list of the steps of a plan card or a run card, and no report of memory writes, compaction, or data profiling.
- The thread store gets `resolveConversationThread(analysisId, userId)`. It gives the newest live conversation of the person in the analysis, or it makes one.
- The comment on `LoopOptions.compaction` in `loop/run-loop.ts` says that a durable loop passes no compaction policy. The durable turn passes one. The comment is corrected.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `tool-call-detail`: a quiet tool emits no call events.
- `harness-working-memory`: the memory tool is quiet.
- `adhoc-analysis-execution`: the ad hoc input carries a required title, and the internal plan takes its title from it.
- `conversation-run-awareness`: the prompt does not repeat what a card shows, and does not report the plumbing.
- `harness-thread-store`: the store resolves the conversation of one person in one analysis.

## Impact

- Code: `harness/src/tools/define-tool.ts`, `harness/src/loop/tool-adapter.ts`, `harness/src/tools/memory/update-working-memory.ts`, `harness/src/tools/execute-analysis.ts`, `harness/src/prompts/conversation.ts`, `harness/src/memory/thread-store.ts`, `harness/src/loop/run-loop.ts`.
- Contract: the input schema of `execute_analysis` in ad hoc mode gets a required field. A model call without it gets a validation error, and the model corrects it. No embedder calls the tool directly.
- Contract: `ThreadStore` gets a new method. This is additive. Each embedder that realizes `ThreadStore` itself must add it, but the embedders use `createThreadStore`.
- Contract: the stream of a turn holds no frame of a quiet tool. A host that counted those frames sees fewer.
- No schema migration, no unique index, no route change.
- Release: a minor version bump of `@inflexa-ai/harness`.

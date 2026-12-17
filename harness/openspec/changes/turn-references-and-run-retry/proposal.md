# Proposal: Typed Turn References and Direct Failed-Run Retry

## Why

Hosts driving an interactive analysis workspace need two harness capabilities that cannot be implemented cleanly at the HTTP edge alone:

1. **Typed `@` references on a chat turn.** When a person attaches structured objects to a message (a file, a selection of rows or columns on a file, a run, a step, or a finding), formatting them into the user's message text mixes UI metadata with human prose, forces the agent to parse untrusted prose, and causes transcripts to repeat UI chips as text. The harness must accept typed `references` apart from `userInput`, validate and sanitize them at the boundary, deliver them to the agent as structured per-turn context, and preserve them as structured metadata on the live stream and stored display.
2. **Direct retry of a failed run.** Retrying a failed run with the same plan is a deterministic action that should not require a chat turn or a model call. `CoreRuntime` needs a direct `retryRun` operation that validates the failed run, launches a new run of the same plan authorized under the caller's session, and links the new run row to the failed run in `cortex_runs`.

## What Changes

- **Browser-safe `TurnReference` contract (`src/contracts/turn-references.ts`)**:
  - Discriminated union for `file` (with optional `selection`: `columns`, `rows` as 1-based indices or `{ from, to }` ranges, `scope`), `run`, `step`, and `finding` references, with strict Zod validation schemas and bounds.
  - Validation and sanitization helper (`sanitizeTurnReferences`) and deterministic model-context formatter (`formatTurnReferences`): identity fields (`path`, `runId`, `stepId`, `findingId`, `columns`) reject control characters, newlines, and secret patterns rather than mutating them; display fields (`label`, `scope`) normalize Unicode, collapse control characters/newlines, and redact secrets.
- **Chat turn & inbox (`src/app/chat-turn-workflow.ts`, `src/app/chat-turn.ts`, `src/app/message-assembly.ts`, `src/app/turn-inbox.ts`, `src/app/in-process-turn.ts`, `src/inbox/items.ts`)**:
  - Accept optional `references` on `OpenChatTurnRequest`, `PrepareChatTurnParams`, `ChatTurnInput`, and `user.message` inbox payloads.
  - Refuse malformed, unsafe, or over-bounded `references` at `open` with `{ kind: "invalid_references", reason }` before writing any thread or inbox row.
  - Enforce idempotency on `messageId` resends over `(threadId, text, references)`.
  - Deliver references to the model as a synthetic `"turn-references"` context record immediately after the user message (for fresh turns, mid-turn queued takes, and wake turns), never as user-typed prose.
  - Carry optional `references` on `MessageStartEvent` (user role), `ChatMessage`, and `ConversationDisplayMetadata` for lossless live and replayed UI chip rendering.
- **Direct failed-run retry (`src/app/retry-run.ts`, `src/tools/execute-analysis.ts`, `src/state/runs.ts`, `src/state/schema.ts`, `src/state/migrations/`, `src/runtime/assemble.ts`)**:
  - Versioned migration adding nullable `retried_from_run_id TEXT REFERENCES cortex_runs(run_id) ON DELETE SET NULL` and a partial index to `cortex_runs`.
  - Expose `retriedFromRunId` on `CortexRunRow` and `InsertRunInput`, and thread optional `retriedFromRunId` through `launchPlanRun` / `reservePlanRun`.
  - Add `retryRun` app service returning `{ runId, retriedFromRunId, planId }` for a newly started linked run (or `{ type: "plan_already_running", planId, activeRunId }` when an active run already holds the plan slot, with no synthetic chat prose appended) and bind `CoreRuntime.retryRun`.
- **Minor version bump**: bump `@inflexa-ai/harness` in `harness/package.json` from `0.57.2` to `0.58.0`.

## Capabilities

### Modified Capabilities
- `chat-turn`: accept typed `references` on chat turns, validate/sanitize at open, deliver as a `"turn-references"` context record, and carry structured references on live frames and stored display metadata.

### New Capabilities
- `run-retry`: direct retry of a failed run through `CoreRuntime.retryRun`, linking the new run to the failed run via `cortex_runs.retried_from_run_id`.

## Impact

- Additive on `ChatTurns.open`, `prepareChatTurn`, `MessageStartEvent`, `ChatMessage`, `ConversationDisplayMetadata`, `LaunchPlanRunInput`, and `CoreRuntime`.
- No tool definition or system prompt is modified, so no prompt/tool eval subset applies.
- `CortexRunRow` gains `retriedFromRunId: string | null` (non-optional nullable, matching `planId` and `userId`); in-repo `cli/` test fixtures that construct `CortexRunRow` or `CoreRuntime` stubs are updated so CI stays green.
- Minor version bump (`0.58.0`) signals the new public surface.

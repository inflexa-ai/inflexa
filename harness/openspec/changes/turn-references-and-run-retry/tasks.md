# Tasks: Typed Turn References and Direct Failed-Run Retry

## 1. Database layer (Stonebraker)
- [x] 1.1 Write failing Postgres tests first, then add versioned migration `20261217140000_link_retried_runs.ts` (`retried_from_run_id TEXT REFERENCES cortex_runs(run_id) ON DELETE SET NULL` + partial index `idx_cortex_runs_retried_from`) and register it in `src/state/migrations/index.ts`.
- [x] 1.2 Update `CortexRunRowSchema` in `src/state/schema.ts` and all queries/inserts/mappers in `src/state/runs.ts` to read and write `retried_from_run_id` (`retriedFromRunId`), and verify the Postgres tests pass.
- [x] 1.3 Update `readItemState` in `src/inbox/items.ts` to also return stored `references` from `items.payload->'references'` for idempotency checks, with test coverage.

## 2. Typed `references` on chat turns (test-first)
- [x] 2.1 Write failing unit tests for `TurnReferenceSchema`, `sanitizeTurnReferences`, and `formatTurnReferences` (all 4 variants, bounds, identity-field rejection on control chars/secrets, display-field sanitization), then implement `src/contracts/turn-references.ts` and `src/app/turn-references.ts` and export from `src/contracts/index.ts`, `src/contracts/schemas/index.ts`, and `src/index.ts`.
- [x] 2.2 Write failing integration tests covering fresh turn delivery, repeated reference on later turn, queued mid-turn delivery, wake-turn delivery (`openWith` + `message-start` + replay), invalid reference refusal, idempotent resend mismatch, and display round-trip.
- [x] 2.3 Add `"turn-references"` to `CONTEXT_KINDS` in `src/memory/ai-sdk-message-storage.ts`, wire `references` into `src/app/message-assembly.ts`, `OpenChatTurnRequest`, `ChatTurnInput`, `ChatTurnRefusal` (`invalid_references`), `resentOpen`, `PrepareChatTurnParams`, `src/app/chat-turn.ts`, `src/app/chat-turn-workflow.ts`, `src/app/turn-inbox.ts`, `src/app/in-process-turn.ts`, and display/event contracts (`MessageStartEvent`, `ChatMessage`, `ConversationDisplayMetadata`, `toChatFrame`, `applyChatFrame`, `createConversationDisplayRecorder`, `conversation-display-storage.ts`), and verify all tests pass.

## 3. Direct failed-run retry (test-first)
- [x] 3.1 Write failing Postgres integration tests in `src/app/test/retry-run.test.ts` covering all spec scenarios (failed run retry with caller auth, non-failed refusals, cross-analysis refusal, no-plan refusal, private-thread protection, authorization refusal, `plan_already_running` refusal, no synthetic chat prose, and `CoreRuntime.retryRun` wiring).
- [x] 3.2 Thread optional `retriedFromRunId` through `LaunchPlanRunInput` and `reservePlanRun` in `src/tools/execute-analysis.ts`, implement `retryRun` in `src/app/retry-run.ts`, bind `CoreRuntime.retryRun` in `src/runtime/assemble.ts`, export from `src/index.ts`, and verify all tests pass.

## 4. Consumer alignment, version bump, and verification
- [x] 4.1 Update `cli/` test helpers/stubs for `CortexRunRow.retriedFromRunId` and `CoreRuntime.retryRun` so `cli` typecheck and tests pass against working-copy `harness`.
- [x] 4.2 Bump `@inflexa-ai/harness` version in `harness/package.json` from `0.57.2` to `0.58.0`.
- [x] 4.3 Run `harness` format, lint, typecheck, build, and changed-package tests through `bell-labs permit --`, plus `cli` typecheck and affected tests. (No tool or prompt is changed, so no prompt/tool eval subset applies.)

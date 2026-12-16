# Tasks

## 1. Memory Port, Pure Derivation, and Tests First

- [x] 1.1 Define `MemoryPort` types, scopes, entries, links, views, and `ResolveOrgId` in `harness/src/memory/port.ts`, plus pure derived-state, confirmation, goal-chain, card/delta/view rendering, and lexical scoring logic in `harness/src/memory/derive.ts` and `harness/src/memory/render.ts`; write failing unit tests in `harness/src/memory/test/derive.test.ts` first covering every derived-state, confidence, contested/refuted, goal `quote_turn`, confirmed-finding, card/delta, and Evidence/Catching-up scenario and verify they pass after implementation.

## 2. Postgres Schema, Migration, and Storage Layer (Stonebraker)

- [x] 2.1 Delegate to Stonebraker (`bell-labs delegate stonebraker --task-file <path>`, slot 2): add the Kysely migration for `cortex_memory_entries`, `cortex_memory_links`, `cortex_memory_embeddings`, `cortex_user_memory` (with composite `(org_id, user_id)` self-FK isolation), and `cortex_memory_writes`, wire `purge-analysis.ts` to delete analysis memory tables while leaving `cortex_user_memory` intact, and implement the SQL query layer in `harness/src/memory/postgres-store.ts`; verify with integration tests in `harness/src/memory/test/postgres-memory.test.ts` and `harness/src/state/test/purge-analysis.test.ts`.

## 3. Postgres Memory Module, Run-Synthesis Fold, and Observer Extraction

- [x] 3.1 Write tests first in `harness/src/memory/test/postgres-memory.test.ts` and `harness/src/memory/test/run-fold.test.ts` covering `write` (analysis entries, goal `quote_turn` rejection, link target validation, `callKey` idempotency, user-in-org isolation, fail-closed missing org), `readTurn` (fresh card with no findings, same-chat omission, unseen delta + bounded recall), `recall` (vector + lexical fallback), `readView` (`evidence`, `catching-up`, `about-me` viewer guard), and `run-ended` fold (normal + small-model failure degradation + idempotency); implement `harness/src/memory/fold.ts` and `harness/src/memory/postgres-memory.ts` and verify all tests pass.
- [x] 3.2 Implement best-effort silent observer extraction (`harness/src/memory/observer-extract.ts`) triggered via `CompactionPolicy.onObserved` in `harness/src/loop/compaction.ts`, `harness/src/loop/run-loop.ts`, and `harness/src/app/chat-turn.ts`; write tests in `harness/src/memory/test/observer-extract.test.ts` and `harness/src/loop/test/compaction.test.ts` verifying silent preference/fact writes and failure isolation.

## 4. Conversation Tools, Turn Assembly, Ad Hoc Run Synthesis, and Runtime Wiring

- [x] 4.1 Replace `update_working_memory` with `remember` (`harness/src/tools/memory/remember.ts`) and `recall_memory` (`harness/src/tools/memory/recall-memory.ts`), remove `harness/src/memory/working-memory.ts` and `harness/src/tools/memory/update-working-memory.ts`, update `harness/src/agents/conversation-agent.ts` and `harness/src/prompts/conversation.ts`, and write tests in `harness/src/tools/memory/test/memory-tools.test.ts` and update `harness/src/agents/test/conversation-agent.test.ts` and `harness/src/agents/test/report-session-agent.test.ts`.
- [x] 4.2 Update `harness/src/memory/ai-sdk-message-storage.ts` (`memory-card` and `memory-delta` kinds + `memoryCursor` metadata), `harness/src/app/message-assembly.ts`, `harness/src/app/chat-turn.ts`, `harness/src/app/chat-turn-workflow.ts`, and `harness/src/app/spawn-report-session.ts` to read/write through `MemoryPort` and `ResolveOrgId`; update `harness/src/app/test/message-assembly.test.ts` and affected chat-turn / spawn tests and verify they pass.
- [x] 4.3 Enable short run synthesis on ad hoc runs (`synthesisEnabled = true`, `runMode`) in `harness/src/tools/execute-analysis.ts`, `harness/src/workflows/execute-analysis.ts`, `harness/src/agents/run-agent.ts`, `harness/src/inbox/run-agent-kinds.ts`, and `harness/src/prompts/run-agent.ts`; replace `ExecuteAnalysisDeps.workingMemory` with `memory: MemoryPort`, read step-seed memory from `MemoryPort`, and fold produced run syntheses via `DBOS.patch("memory-run-fold")`; update `harness/src/tools/test/execute-analysis.test.ts`, `harness/src/workflows/test/step-seed.test.ts`, and `harness/src/workflows/test/execute-analysis.test.ts` and verify they pass.
- [x] 4.4 Wire optional `memory?: MemoryPort` and `resolveOrgId?: ResolveOrgId` in `harness/src/runtime/assemble.ts`, expose `CoreRuntime.memory`, export the memory port types and `createPostgresMemory` from `harness/src/index.ts`, and verify `harness` build, typecheck, lint, and `cli` typecheck pass.

## 5. Verification and Before/After Token Measurement

- [x] 5.1 Run the deterministic 24-turn thread benchmark (6 runs × 4 findings, 6 constraints, 4 hypotheses, 2 compactions at turns 9 and 18, 14 write turns; tokenized with `countTokens` in `harness/src/memory/count-tokens.ts` over assembled context records) against the new `MemoryPort` (`readTurn` + `contextRecordsFor`), comparing `totalTokens`, `totalChars`, `maxRecordTokens`, and `nonEmptyRecords` against the identical baseline fixture (20,136 tokens, 63,845 chars, 1,875 max record tokens, 21 non-empty records), and record both runs in the lane report and PR description.
- [x] 5.2 Run changed package tests via `bell-labs permit --`, `bun run build`, `bun run typecheck`, `bun run lint`, and `bun run format:check` in `harness/`, plus `cli` typecheck against the linked working-copy harness, and verify zero failures.

## Workflow follow-up

- Run `bell-labs audit --change memory-module --issue https://github.com/inflexa-ai/inflexa/issues/1082` and address critical findings before build.
- After review approval and clean history, run `openspec sync` and `openspec archive` as the last commit before marking the PR ready.

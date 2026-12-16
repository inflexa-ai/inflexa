# Proposal

## Why

The harness currently splits memory across a mutable per-analysis JSONB working-memory blob (`cortex_working_memory`), run syntheses, and chat transcripts, and re-injects the full working-memory render into the conversation whenever any entry changes. Replacing this with one swappable memory module behind a port separates organization-scoped user preferences from an append-only analysis claim log, folds every run synthesis (plan and ad hoc) automatically, and injects only a compact card or unseen delta so long threads stay bounded and preserve prompt-cache prefixes.

## What Changes

- Introduce one harness memory module behind a `MemoryPort` interface (`write`, `readTurn`, `recall`, `readView`) with a Postgres realization (`createPostgresMemory`) wired by default in `assembleCoreRuntime` and exposed on `CoreRuntime.memory`.
- Add user-in-organization preference memory keyed by `(orgId, userId)` with strict organization isolation, learned silently through the observer pass of compaction and `remember`, and readable through `readView("about-me")`. Add optional `resolveOrgId` on `CoreRuntimeDeps` (fail-closed when absent: no user memory is read or written without an organization scope).
- Replace mutable JSONB working memory with an append-only analysis memory log of typed entries (`goal`, `decision`, `constraint`, `hypothesis`, `question`, `finding`, `caveat`, `deliverable`) and typed links (`supports`, `supersedes`, `refutes`, `answers`, `serves_goal`, `refines`, `drops`, `duplicates`, `from_run`, `quote_turn`), with deterministic state derivation, goal adoption gated on `quote_turn`, low-confidence hiding, contested-vs-refuted rules, and confirmed-finding derivation.
- **BREAKING** Replace `update_working_memory` with `remember` (quiet write tool for analysis entries and user preferences) and `recall_memory` (relevance query tool). Remove `src/memory/working-memory.ts` and `src/tools/memory/update-working-memory.ts`.
- **BREAKING** Replace full `working-memory` context record re-injection with append-only `memory-card` (on first turn and after compaction; preferences, goal chain, constraints/decisions, no findings) and `memory-delta` (only unseen entries from outside the same chat plus up to 3 recalled entries; empty delta appends nothing).
- **BREAKING** Enable run synthesis for ad hoc runs (`synthesisEnabled = true` for both plan and ad hoc runs), prompting the run agent for a short synthesis on ad hoc runs, and automatically fold every produced run synthesis into analysis memory via `memory.write({ draft: { kind: "run-ended", runId } })`.
- **BREAKING** Replace `workingMemory` with `memory: MemoryPort` on `ExecuteAnalysisDeps` and `AssembleMessagesArgs` (plus optional `memory` and `resolveOrgId` on `CoreRuntimeDeps` and `PrepareChatTurnDeps`), and update step seeds and report-session spawn to read from `MemoryPort`.
- Keep observation-log compaction as the memory of one chat, and trigger best-effort silent preference and durable analysis extraction after each observation pass.
- Update `purgeAnalysis` to delete the new analysis memory tables while leaving organization-scoped user preferences untouched.

## Capabilities

### New Capabilities
- `memory-module`: Swappable memory port (`write`, `readTurn`, `recall`, `readView`), user-in-org preferences with organization isolation, append-only analysis log with derived states, run-synthesis fold, `remember` and `recall_memory` tools, and silent observer extraction.

### Modified Capabilities
- `harness-working-memory`: Retire mutable working-memory store and `update_working_memory` tool in favor of `memory-module` (keep read-only step-seed projection from analysis memory).
- `chat-turn`: Replace full `working-memory` context records with append-only `memory-card` (fresh/post-compaction) and `memory-delta` (incremental unseen entries plus bounded recall).
- `adhoc-analysis-execution`: Enable short run synthesis from the run agent on ad hoc runs (`synthesisEnabled = true`).
- `analysis-purge`: Reclaim analysis memory tables (`cortex_memory_entries`, `cortex_memory_links`, `cortex_memory_embeddings`, `cortex_memory_writes`) without touching user-in-org memory.

## Impact

- Harness public surface (`harness/src/index.ts`, `CoreRuntime`, `CoreRuntimeDeps`, `ExecuteAnalysisDeps`, `PrepareChatTurnDeps`, `AssembleMessagesArgs`).
- Harness Postgres schema (one new Kysely migration adding memory tables and indexes; old tables remain untouched in SQL for upgrade safety).
- Conversation agent tools and prompt (`harness/src/agents/conversation-agent.ts`, `harness/src/prompts/conversation.ts`), run agent prompt and seed (`harness/src/prompts/run-agent.ts`, `harness/src/agents/run-agent.ts`, `harness/src/inbox/run-agent-kinds.ts`), chat turn assembly and compaction (`harness/src/app/message-assembly.ts`, `harness/src/app/chat-turn.ts`, `harness/src/app/chat-turn-workflow.ts`, `harness/src/loop/compaction.ts`, `harness/src/loop/run-loop.ts`), execution workflow (`harness/src/tools/execute-analysis.ts`, `harness/src/workflows/execute-analysis.ts`), report-session spawn (`harness/src/app/spawn-report-session.ts`), and `purgeAnalysis` (`harness/src/state/purge-analysis.ts`).
- Embedders (CLI and managed hosts) continue to compile with default `createPostgresMemory` and optional `memory` / `resolveOrgId`; breaking contract changes are documented in the PR description for subsequent embedder adoption.

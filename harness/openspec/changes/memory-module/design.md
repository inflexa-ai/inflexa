# Design

## Context

See `proposal.md` for motivation and scope. The harness previously stored analysis memory in a mutable `cortex_working_memory` JSONB row re-injected in full on every change, had no user-in-organization preference store, skipped run synthesis on ad hoc runs, and kept memory unabstracted behind a port. Meanwhile, observation-log compaction already manages single-chat memory (`loop/observation.ts`), and `AuthContext` is strictly opaque to the harness (`auth/types.ts`).

## Goals / Non-Goals

**Goals:**
- One swappable `MemoryPort` interface (`write`, `readTurn`, `recall`, `readView`) exported from `@inflexa-ai/harness` with a default Postgres realization (`createPostgresMemory`).
- Strict `(orgId, userId)` isolation for user preferences enforced at both the application boundary and Postgres schema constraints, failing closed when `resolveOrgId` is unbound.
- Append-only analysis log with deterministic state derivation, goal adoption gated on `quote_turn`, low-confidence hiding, contested-vs-refuted rules, and confirmed-finding derivation.
- Internal run-synthesis fold triggered automatically at the end of both plan and ad hoc runs, with short synthesis guidance for ad hoc runs.
- Append-only turn injection (`memory-card` on fresh/post-compaction views, `memory-delta` only when unseen external entries or bounded recall exist), keeping prompt caches hot and cutting long-thread memory token overhead.
- Silent preference and durable-fact extraction after each observation-log compaction pass without altering the observation log format.

**Non-Goals:**
- No UI surfaces (Evidence page, Catching-up banner, or "What Inflexa knows about me" settings UI) — hosts consume `readView` later.
- No third-party memory adapter (e.g., Honcho) in this change; `MemoryPort` defines the boundary so one can be plugged in later.
- No project-level memory store — project state is a host compilation; pinned findings reference analysis memory entry ids.
- No changes to workspace file search (`cortex_file_index`) or CLI/managed host adoption in this PR.

## Decisions

### 1. Four-operation `MemoryPort` interface
`MemoryPort` exposes four core operations (`write`, `readTurn`, `recall`, and `readView`) plus an optional `purgeAnalysis?(analysisId)` hook so non-Postgres adapters can reclaim external state when `createAnalysisPurge` runs. `write` accepts single or batched entry/preference drafts (`entry`, `entries`, `preference`, `preferences`, `run-ended`). Step seeds (`executeAnalysis`) read active goals and constraints via `recall({ scope, query: "", types: ["goal", "constraint"], includeInactive: true, limit: 50 })`, and `spawnReportSession` renders the anchor snapshot from `readView("evidence")` plus active constraints/decisions. This keeps the port surface minimal so any future adapter implements one small contract.

*Alternative considered:* Adding dedicated `readStepMemory` or `renderSeed` methods on `MemoryPort`. Rejected because every new port method multiplies adapter surface area when `recall` + `readView` already expose the exact structured data.

### 2. Fail-closed `ResolveOrgId` hook for user-in-org scope
The harness never inspects `AuthContext` (`auth/types.ts`). To key user preferences by `(orgId, userId)` without leaking across tenants or breaking embedders that have not yet adopted the port, `CoreRuntimeDeps` accepts an optional `resolveOrgId?: (session: ViewSession) => string | undefined | Promise<string | undefined>`. Every turn (user turns, wake turns, and recovered workflows) resolves `orgId` fresh from the live authorized `session` via `resolveOrgId(session)` rather than caching an unverified org id in workflow input or thread rows. When `resolveOrgId` is absent, returns empty/`undefined`, or the turn has no live credential, user-scope reads return empty and user-scope writes reject with `org_required`.

*Alternative considered:* Storing `orgId` statically in `ChatTurnInput` or defaulting missing `orgId` to `"local"`. Rejected because cached org ids could outlive revoked org membership on wake turns, and a shared `"local"` default would silently pool multi-tenant embedders before they adopt `resolveOrgId`.

### 3. Memory cursor and seen-entry tracking in message metadata (`providerOptions.cortex`)
`contextRecordMessage` stores `memoryCursor`, `seenEntryIds`, and `memoryOrgId` alongside `contextKind` (`"memory-card"` | `"memory-delta"`) and `contextHash` in `providerOptions.cortex`. On each turn, `message-assembly.ts` inspects the active history view and re-authorizes any historical `memory-card` against the live resolved `orgId` (stripping its `Your preferences:` section and forcing a fresh card whenever `memoryOrgId` differs from the live `orgId`). The same re-authorization also runs outside the DBOS `chat-turn.prepare` checkpoint in `chat-turn-workflow.ts` so replayed turns never leak prior-org preferences. If no `memory-card` exists in the view (first turn, org switch, or right after an observation marker), it calls `readTurn(..., fresh: true)`; otherwise it collects the union of `seenEntryIds` and the highest `memoryCursor` in the view and calls `readTurn(..., fresh: false, cursor, seenEntryIds)`.

Cards are bounded to 8,000 characters (preferences, goal chain, constraints/decisions; no findings). Deltas are bounded to 6,000 characters (unseen external entries past `cursor`, plus at most 3 older entries not in `seenEntryIds`). When unseen external entries exceed the delta budget, `cursor` advances only to the `seq` of the last included entry so remaining entries arrive on the next turn without silent loss.

*Alternative considered:* A separate `cortex_chat_memory_cursors` Postgres table. Rejected because thread retraction (`retractLastTurn`), DBOS replay, and compaction markers would have to synchronize an out-of-band cursor table; storing cursor and seen ids on the message row makes retraction, replay, and compaction self-consistent by construction.

### 3b. Verifiable `quote_turn` citations
In the `remember` tool and silent observer preference extraction, the model supplies a verbatim `quote` from a person message in the current chat when writing a `goal`, citing a person turn to refute a claim, or saving an observed preference. `findQuotedUserTurn` matches `quote` against genuine non-synthetic `user` rows in `messages` for the current thread and produces a stable citation `${threadId}:msg:${messageId}` (falling back to `${threadId}:${seq}` when no display message id exists). Inside `MemoryPort.write`, the Postgres realization verifies every `quote_turn` target against `cortex_analysis_threads`, `cortex_message_ids`, and `messages`, rejecting nonexistent, retracted, cross-analysis, or non-person (assistant/tool/synthetic) targets with `invalid_quote_turn`.

### 4. Postgres schema and composite tenant constraints (delegated to Stonebraker)
One new Kysely migration adds five tables and runs an idempotent additive backfill from `cortex_working_memory`:
- `cortex_memory_entries` (`id` PK, `seq` identity, `analysis_id`, `type`, `title`, `text`, `confidence`, `origin`, `author_kind`, `author_id`, `author_chat_id`, `author_run_id`, `author_step_id`, `created_at`), indexed by `(analysis_id, seq)` plus partial descending indexes for bounded context/other loads (`MAX_ANALYSIS_MEMORY_ROWS = 2,000` per group in one snapshot).
- `cortex_memory_links` (`id` identity PK, `analysis_id`, `source_id`, `relation`, `target`, `target_entry_id`), with composite FKs `(analysis_id, source_id)` and `(analysis_id, target_entry_id)` -> `cortex_memory_entries(analysis_id, id) ON DELETE CASCADE`, relation-to-`target_entry_id` CHECK, and `UNIQUE (analysis_id, source_id, relation, target)`.
- `cortex_memory_embeddings` (`entry_id` PK FK -> entries ON DELETE CASCADE, `analysis_id`, `embedding vector` with `STORAGE MAIN` and `toast_tuple_target = 8160`), with candidate-filtered cosine scoring before `LIMIT`.
- `cortex_user_memory` (`id` PK, `seq` identity, `org_id`, `user_id`, `text`, `source`, `author_kind`, `author_id`, `author_chat_id`, `supersedes_id`, `drops_id`, `created_at`), with composite unique `(org_id, user_id, id)` and composite self-FKs on `(org_id, user_id, supersedes_id)` and `(org_id, user_id, drops_id)` so cross-org or cross-user links are impossible at the database constraint level.
- `cortex_memory_writes` (`call_key` PK, `analysis_id`, `org_id`, `user_id`, `entry_ids TEXT[]`, `created_at`) with an XOR scope CHECK for durable step rerun idempotency.

Legacy tables (`cortex_working_memory`, `cortex_applied_memory_edits`) remain undropped in SQL for safe upgrades and remain covered by `purgeAnalysis`.

### 5. Internal run-synthesis fold and ad hoc short synthesis
`execute-analysis.ts` sets `synthesisEnabled = true` for both `"plan"` and `"adhoc"` modes and passes `runMode`. On ad hoc runs, the run agent seed and `run.steps.ended` item instruct the run agent to submit a concise synthesis (`themes` may be empty). Immediately after a synthesis is produced in `executeAnalysis`, a `DBOS.patch("memory-run-fold")`-guarded `DBOS.runStep` calls `memory.write({ scope, draft: { kind: "run-ended", runId }, callKey: "run-fold:" + runId })` before posting `agent.report` to subscribed threads, so wake turns immediately receive the folded findings in their delta. Fold model failures degrade gracefully to deterministic appends (all findings as `new`, all limitations as `caveat`).

### 6. Silent observer extraction via post-observation callback
`OBSERVER_PROMPT` and `REFLECTOR_PROMPT` stay unchanged so existing observation-log compaction behavior and evals do not regress. `CompactionPolicy` gains an optional `onObserved?: (newObservations: string) => Promise<void>` hook invoked best-effort after an observation pass appends new observations. In `chat-turn.ts`, this hook runs one small-model extraction call over the newly produced observations to extract user preferences (when `orgId` is present) and durable non-goal analysis entries, writing them via `memory.write`.

## Risks / Trade-offs

- **[Risk] Fold small-model returns malformed JSON or invents entry IDs** → Validate strictly with Zod, drop any link whose target does not exist in active entries, enforce `supports` cannot target `goal`, and fall back to deterministic `new` findings + `caveat` entries on model/parse failure.
- **[Risk] DBOS replay on in-flight workflows from older releases** → Guard the new `memory.fold-run-synthesis` step in `executeAnalysis` with `DBOS.patch("memory-run-fold")` and keep `runMode` optional (defaulting to `"plan"`).
- **[Risk] Old stored threads contain `contextKind: "working-memory"` messages** → Retain `"working-memory"` in `CONTEXT_KINDS` reader vocabulary in `ai-sdk-message-storage.ts` so `observationChunks` continues skipping legacy records cleanly.
- **[Risk] Recall without embeddings (or embedding provider outage)** → Fall back seamlessly to tokenized lexical containment scoring so `recall` and `readTurn` never fail when embeddings are unavailable.

## Migration Plan

1. Deploy new harness version; `initCortexState` applies the additive Postgres migration (`cortex_memory_*` and `cortex_user_memory` tables).
2. Existing embedders continue booting with the default `createPostgresMemory` and user-scope fail-closed until they wire `resolveOrgId` (and optionally a custom `MemoryPort` or `readView` routes).
3. Rollback is non-destructive because legacy tables are not dropped.

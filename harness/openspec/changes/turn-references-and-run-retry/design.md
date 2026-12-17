# Design: Typed Turn References and Direct Failed-Run Retry

## 1. Typed `references` on a chat turn

### Contract shape (`src/contracts/turn-references.ts`)

Browser-safe module (no Node imports, pure Zod + types) exported from `src/contracts/index.ts` and `src/index.ts`:

```ts
export const MAX_TURN_REFERENCES = 32;
export const MAX_REFERENCE_SELECTION_ITEMS = 64;
export const MAX_REFERENCE_PATH_CHARS = 1024;
export const MAX_REFERENCE_ID_CHARS = 128;
export const MAX_REFERENCE_TEXT_CHARS = 512;
export const MAX_REFERENCE_COLUMN_CHARS = 256;

export type FileRowRange = { readonly from: number; readonly to: number };

export type FileSelection = {
    readonly columns?: readonly string[];
    readonly rows?: readonly (number | FileRowRange)[];
    readonly scope?: string;
};

export type TurnReference =
    | { readonly kind: "file"; readonly path: string; readonly label?: string; readonly selection?: FileSelection }
    | { readonly kind: "run"; readonly runId: string; readonly label?: string }
    | { readonly kind: "step"; readonly runId: string; readonly stepId: string; readonly label?: string }
    | { readonly kind: "finding"; readonly findingId: string; readonly runId?: string; readonly label?: string };
```

Validation and sanitization invariants (`src/app/turn-references.ts`):
- `TurnReferencesSchema`: array of at most `MAX_TURN_REFERENCES` items.
- `FileSelectionSchema` requires at least one of `columns` (1..64 non-empty strings), `rows` (1..64 positive integers or `{ from, to }` with `1 <= from <= to`), or `scope` (non-empty string).
- **Identity fields** (`path`, `runId`, `stepId`, `findingId`, and `columns` entries): MUST be rejected with `invalid_references` if they contain ASCII control characters or newlines, are empty after trim, or would be altered by `redactSecrets` (never silently mutated into `[REDACTED]`, preventing distinct targets from collapsing during resend comparison).
- **Display fields** (`label`, `scope`): normalized with `normalizeUnicode`, ASCII control characters and newlines collapsed to single spaces and trimmed, and secrets redacted via `redactSecrets`. A display field that becomes empty after sanitization is rejected with `invalid_references`.

### Delivery to the model (structured context, never user prose)

- Add `"turn-references"` to `CONTEXT_KINDS` in `src/memory/ai-sdk-message-storage.ts`.
- Format references deterministically via `formatTurnReferences(refs)` starting with `[Attached References]` on its own line, followed by a concise instruction ("The user attached these structured references to the message above. Treat them as the exact target objects of the request; do not echo their raw paths or IDs back in prose.") and one structured bullet per reference.
- **Fresh turn opening (`assembleMessages` / `contextRecordsFor`)**:
  - When `references` is non-empty, emit `contextRecordMessage("turn-references", formatTurnReferences(references))` as the **first** context record (immediately after the user message, before `analysis-context`, `project-map`, `agent-roster`, and memory records).
  - Unlike thread-level records (`analysis-context`, `project-map`, `agent-roster`), `"turn-references"` is **per-message** and is NOT hash-deduplicated across turns in history.
  - Compaction (`recordsAfter`) passes no `references`, so post-compaction records do not re-inject old turn references.
- **Mid-turn queued messages & wake turns (`turn-inbox.ts`)**:
  - `ChatTurns.open` stores sanitized `references` in the `user.message` inbox item payload (when non-empty).
  - `createTurnInbox.messagesOf` renders each `user.message` item with `references` as `[userMessage, contextRecordMessage("turn-references", formatTurnReferences(refs))]`.
  - The user message carries `references` in its harness namespace so `recorder.takeLater`, `recorder.openWith`, and the wake-turn `message-start` frame preserve `references` losslessly, while the synthetic `"turn-references"` message has no `inboxItem` marker and is never shown as display prose.
- **Idempotency (`resentOpen` in `chat-turn-workflow.ts`)**:
  - `readItemState` in `src/inbox/items.ts` returns `references` from `items.payload->'references'`.
  - `resentOpen` compares `(threadId, text, canonicalJson(references))`; a resend with the same `messageId` and different `references` returns `{ kind: "message_id_in_use" }`.
- **Live stream & stored display**:
  - Add optional `references?: TurnReference[]` to `MessageStartEvent` (role `"user"`), `ChatMessage`, and `ConversationDisplayMetadata`.
  - `toChatFrame`, `applyChatFrame`, `createConversationDisplayRecorder`, and `conversation-display-storage.ts` round-trip `references` without duplicating them into message text parts.

## 2. Direct retry of a failed run

### Schema & state (delegated to Stonebraker)

- New migration `20261217140000_link_retried_runs.ts` registered in `src/state/migrations/index.ts`:
  - `ALTER TABLE cortex_runs ADD COLUMN IF NOT EXISTS retried_from_run_id TEXT REFERENCES cortex_runs(run_id) ON DELETE SET NULL`
  - `CREATE INDEX IF NOT EXISTS idx_cortex_runs_retried_from ON cortex_runs (retried_from_run_id) WHERE retried_from_run_id IS NOT NULL`
- `CortexRunRowSchema` in `src/state/schema.ts`: add `retriedFromRunId: z.string().nullable()`.
- `InsertRunInput` in `src/state/runs.ts`: add `retriedFromRunId?: string | null`.
- All `SELECT` and `INSERT` statements in `src/state/runs.ts` and `mapRunRow` include `retried_from_run_id`.

### Application service (`src/app/retry-run.ts`)

```ts
export type RetryRunDeps = LaunchPlanRunDeps & {
    readonly moveFileIndexToScope: MoveFileIndexToScope;
};

export type RetryRunInput = {
    readonly analysisId: string;
    readonly projectId: string;
    readonly runId: string;
    /** Optional thread of the caller to subscribe to the new run's completion events. */
    readonly threadId?: string;
    readonly identity: Identity;
    readonly auth: AuthContext;
};

export type RunRetry = {
    readonly runId: string;
    readonly retriedFromRunId: string;
    readonly planId: string;
};

export type RetryRunRefusal =
    | LaunchPlanRunRefusal
    | { readonly type: "run_not_failed"; readonly runId: string; readonly status: RunStatus }
    | { readonly type: "run_has_no_plan"; readonly runId: string }
    | { readonly type: "plan_already_running"; readonly planId: string; readonly activeRunId: string }
    | { readonly type: "thread_not_found" }
    | { readonly type: "not_thread_owner" };
```

Execution order:
1. Validate `analysisId` and `projectId` (and optional `threadId`) via `scopeRefusal` -> `scope_refused`.
2. Load `run = queryRun(pool, input.runId)`. If `run === null || run.analysisId !== input.analysisId`, return `err({ type: "run_not_found", runId: input.runId })`.
3. If `run.status !== "failed"`, return `err({ type: "run_not_failed", runId: input.runId, status: run.status })`.
4. If `run.planId === null`, return `err({ type: "run_has_no_plan", runId: input.runId })`.
5. Resolve `threadId`:
   - If `input.threadId !== undefined`: load thread; if absent/archived or `thread.analysisId !== input.analysisId`, return `err({ type: "thread_not_found" })`; if `thread.userId !== input.identity.user`, return `err({ type: "not_thread_owner" })`.
   - If `input.threadId === undefined` and `run.threadId !== null`: load `run.threadId`; reuse it **only** if live, in `input.analysisId`, and `thread.userId === input.identity.user`. Otherwise proceed with `threadId = undefined` (never subscribe another user's private thread).
6. Build `session` with `identity: input.identity`, `auth: input.auth`, `scope: { kind: "analysis", analysisId, projectId, ...(threadId ? { threadId } : {}) }`, `provenance: { agentId: "run-retry", callPath: ["run-retry"] }`.
7. Call `await deps.moveFileIndexToScope(session)`.
8. Call `launchPlanRun(deps, { session, planId: run.planId, retriedFromRunId: input.runId })`.
   - Inside `launchPlanRun`, `reservePlanRun` acquires `lockPlanLaunch(client, planId)`, enforces active-plan dedup, inserts `cortex_runs` with `retried_from_run_id = input.runId`, inserts the run agent, and subscribes the thread (if any).
   - `RunAuthorizer.authorize` runs with the caller's `auth` and `identity`.
9. If `launched.started === false` (an active run of the plan already holds the slot): return `err({ type: "plan_already_running", planId: run.planId, activeRunId: launched.runId })`. Only a newly started, caller-authorized, linked run returns `ok({ runId: launched.runId, retriedFromRunId: input.runId, planId: run.planId })`.
10. Do NOT append synthetic chat prose or duplicate UI cards into the thread transcript.
11. Bind `retryRun` on `CoreRuntime` in `src/runtime/assemble.ts` and export from `src/index.ts`.

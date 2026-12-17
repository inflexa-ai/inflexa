# Design: Port GUI design principles to the TUI (part 1)

## Architecture

### 1. One chat per analysis (`conversation` route)

- **Server (`src/server/routes/conversation.ts`)**:
  - `GET /api/v1/analyses/:analysisId/conversation` calls `opts.threads(pool).resolveConversationThread(analysisId, "local")`, enriches the thread with `ThreadActivity` (`runningTurnId`, `pendingAsks`, `attention`), and returns `ThreadSummary`.
  - `POST /:analysisId/threads/:threadId/chat`, `GET /:analysisId/threads/:threadId/stream`, `GET /:analysisId/threads/:threadId/agents`, `DELETE /:analysisId/threads/:threadId/inbox/:messageId`, and `GET /:analysisId/threads/:threadId/background` verify that `threadId` exists and belongs to `analysisId` via `liveThreadOf`. Unknown or foreign thread ids receive `404 not_found`. No client can mint a new thread id.
  - Multi-session mutation routes (`PATCH /:analysisId/threads/:threadId`, `DELETE /:analysisId/threads/:threadId`, `POST /:analysisId/threads/:threadId/restore`, `POST /:analysisId/threads/:threadId/purge`) are removed. `GET /:analysisId/threads` stays read-only for listing report children (`?type=report&parentThreadId=...`).
  - `API_VERSION` bumps from 11 to 12.
- **Client & TUI (`src/client/conversation.ts`, `src/tui/hooks/thread.ts`, `src/tui/commands.tsx`, `src/modules/harness/dev/chat.ts`)**:
  - `fetchConversation(analysisId)` calls `GET {A}/conversation`.
  - `resolveThreadId` calls `fetchConversation(analysisId)` and never generates a local UUID. On failure, it notifies and returns `null` so the scope stays unbound until retry.
  - Multi-session TUI commands (`session.new`, `session.switch`, `session.rename`, `session.delete`, `session.restore`, `session.purge`) and `<leader>s` are removed. Report session navigation (`session.report-switch`, `session.open-report-page`, `session.open-parent`, `session.open-report`) and `session.copy-id` remain.

### 2. Common Detail Pane (`src/tui/hooks/detail_pane.ts`, `src/tui/layout/detail_pane.tsx`)

- **State store (`hooks/detail_pane.ts`)**:
  - Holds a navigation stack of `DetailTarget`:
    - `{ kind: "runs" }`
    - `{ kind: "run"; runId: string; title?: string; selectedStepId?: string }`
    - `{ kind: "plan"; planId: string; fallback?: PlanCardFallback; selectedStepId?: string }`
    - `{ kind: "template"; templateRef: string; templateSource?: "custom" | "knowledge"; stepName: string }`
  - `openDetail(target, returnFocus?)` saves the currently focused renderable (when opening from closed) and pushes/replaces the top target.
  - `pushDetail(target)` drills deeper (e.g. runs list → run → template).
  - `popDetail()` steps back one level; when the stack empties, closes the pane and restores focus to the saved renderable (falling back to composer or scroll pane if detached).
  - `closeDetail()` clears the stack and restores focus immediately.
- **Responsive layout (`app.tsx`)**:
  - Wide (`dims().width >= size.breakpointWide`, 120 cols): chat column takes remaining flex width; detail pane renders beside chat in the right column (width `Math.min(72, Math.max(48, Math.floor(dims().width * 0.45)))`), replacing the narrow sidebar rail while open so chat keeps comfortable reading width.
  - Narrow (`dims().width < size.breakpointWide`): detail pane takes `width="100%"` while chat stays mounted with `visible={false}` to preserve scroll position and stream state.
- **Keymap**:
  - Pane registers a `MODE_BASE` layer gated on `target: paneRef` (so it never interferes with the composer or modal dialogs): `↑`/`↓`/`j`/`k` navigate rows, `enter` opens/selects, `space` toggles collapsible groups/disclosures, `@` appends a reference to the composer draft and focuses the composer, `esc` pops/closes, `q` closes.
  - Global `MODE_BASE` binding `<leader>d` (or clicking chat/pane) toggles focus between chat and an open side-by-side detail pane.

### 3. Composer Reference Helper (`src/tui/hooks/composer_draft.ts` or helper in `app.tsx`)

- Pure function `appendDraftReference(currentText: string, ref: string): string` appends `@<ref>` (or a recovery draft prompt) without destroying existing unsent text, adding a single space separator when `currentText` does not end in whitespace.
- On narrow terminals, adding a reference closes the full-width detail pane so the composer is visible; on wide terminals, keeps the pane and its selection intact while moving focus to the composer.

### 4. Compact Tool Status & Quiet Compaction (`src/tui/components/tool_status_block.tsx`, `src/tui/layout/message_block.tsx`)

- Pure grouping helper `groupMessageParts(parts)` groups consecutive non-agent `tool-call` parts within a turn into one `ToolGroup`:
  - **Live**: if any call in the group is `running`, renders one live status line (`◐ Running: <tool> <detail> · <N> tools` plus subagent activity when present).
  - **Completed**: renders one collapsed disclosure line (`▸ Ran <N> tool(s) · <total duration>`). Clicking expands to show each `ToolBlock`.
  - **Attention**: failed (`error`), denied (`denied`), or backgrounded (`backgrounded`) calls always render visibly below the summary line even while collapsed so actionable failures and background work are never hidden.
- `data-compaction` parts render `null` in `MessageBlock`, and system messages containing only `data-compaction` render nothing.

### 5. Analysis Rail (`src/tui/layout/sidebar.tsx`)

- Sections in order:
  1. `ANALYSIS`: analysis name, project name, Local files rows (`LocalFilesRows`), and compact report-parent context when a report session is open.
  2. `ATTENTION` (hidden when empty): open thread attention (approval/ask), paused work items, runs with open asks (`needs you: ...`), failed transfers, failed package flights. Clicking acts directly (focuses prompt / opens run / opens failed flight).
  3. `RUNS`: compact clickable rows for active runs (`● <title> · <done>/<total> · <age>`) and newest 3 terminal runs (`✓ <title> · <when>`). No embedded `RunBlock` step list. Clicking a run opens that run in the detail pane; clicking `RUNS` opens the runs list.
  4. `TRANSFERS` / `PACKAGES` / `AGENTS`: shown only when active/non-empty (existing behavior).
- `SESSION`, `USAGE`, and `MODELS` sections are removed from the rail. `view.usage` is added to the command palette (`commands.tsx`).
- `ActivityPanel` remains the single live-work summary strip above the composer when a run or background call is active, and clicking/activating it opens the focused run in the detail pane.

### 6. Plans in Chat & Detail Pane (`src/tui/components/plan_card_block.tsx`, `src/tui/layout/plan_detail_pane.tsx`, `src/tui/components/plan_layers.ts`)

- `PlanCardBlock` drops `planToDag` completely. Renders compact card: title, step count, open/template counts, flagged-only grounding note, and `[View plan]` + `[Run plan]` / `[Open run ↗]` actions.
- `planLayersOf(steps)` computes topological layers `L1`, `L2`, ... from `depends_on` (cycle-safe).
- `PlanDetailPane` fetches `GET {A}/plans/:planId` (`fetchPlan`) and renders:
  - Header + lifecycle status (`Proposed`, `Launched`, `Superseded by <id>`, `Unavailable`).
  - Actions: `r` Run plan (calls `approvePlan`, transitions directly to `{ kind: "run", runId }` on `started: true` or stale `started: false`, displays conflict reasons on 409), `o` Open run (when `runIds.length > 0`), `s` Open superseding plan (when `supersededBy !== null`), `@` Reference plan/step in composer.
  - Selectable step rows grouped under `L1`, `L2`, ... headings.
  - Selected step panel: open step shows goal (`question`), acceptance criteria, constraints; template step shows template ref, source (`custom` / `knowledge`), slots (filled from grounding settings / custom template render metadata + unresolved), and script preview when available via `fetchTemplate`; grounding sources and caveats sit behind collapsed disclosures (`g` / `c` or click).

### 7. Runs in Detail Pane (`src/tui/layout/run_detail_pane.tsx`)

- **Runs list** (`{ kind: "runs" }`): fetches `GET {A}/runs` (merged with live `activeRunProgress` / `pausedRunOf`), lists runs with semantic titles, status glyph, `done/total` or elapsed/finish time, and attention marker. `enter` opens `{ kind: "run", runId }`, `@` references the run.
- **Run detail** (`{ kind: "run", runId }`):
  - Fetches `fetchRun`, `fetchRunDecisions`, `fetchRunMethods`, and `fetchArtifacts(analysisId, { runId })`.
  - While `status === "running"`, subscribes to `streamRun` (and updates on `pollTicks`) to keep step statuses, phase/activity log entries, and run completion live — preserving `selectedStepId` across updates.
  - Joins `detail.plan.steps` and `detail.steps` by `stepId` so every planned step appears with its semantic name, agent, layer, and execution state.
  - Groups steps into collapsible sections: `Active` (open by default), `Failed & blocked` (open by default), `Queued` (open when active/failed empty, else toggleable), and `Completed` (collapsed by default).
  - Selected step inspector: semantic name, status, elapsed/duration, attempts, blocker/error (shown immediately), methods (templates + grounded rules/sources), files (`GET {A}/artifacts?runId&stepId` with external open and `@` reference), collapsed logs (`l` toggle), collapsed usage (`u` toggle). Never renders step summaries.
  - Recovery actions:
    - `r` Resume paused run (`resumePausedWork`) + `h` Hold retrying run (`holdPausedWork`) when `pausedRunOf` matches.
    - `a` Answer open run ask (focuses docked `RunAskPrompt`) when `run.ask` is present.
    - `c` Cancel running run (`cancelRun` behind danger `ConfirmDialog`).
    - `d` Diagnose / retry in chat (appends run + step reference prompt to composer draft and focuses composer).
    - `@` Reference run or selected step in composer.

### 8. Client Fetchers (`src/client/runs.ts`, `src/client/artifacts.ts`)

- Add `fetchPlans`, `fetchPlan`, `approvePlan`, `fetchRunMethods` to `src/client/runs.ts`.
- Add `fetchArtifacts` to `src/client/artifacts.ts`.
- Update `src/tui/layout/design_gallery.tsx` and `design_gallery_fixtures.ts` with exhibits for every new and changed component and state, and remove the old plan DAG exhibits.

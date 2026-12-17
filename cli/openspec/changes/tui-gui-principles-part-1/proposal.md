# Proposal: Port GUI design principles to the TUI (part 1)

## Why

The terminal UI currently splits work across modal dialogs, a crowded multi-section sidebar (mixing session metadata, live run step lists, token accounting, and model configuration), per-tool chat blocks, an inline ASCII plan DAG, and multi-session commands (`New`, `Switch`, `Rename`, `Remove`, `Restore`, `Delete`). The redesign establishes one continuous conversation per analysis, quiet internal operations, compact chat cards that open an interactive detail view, layered plan step rows with direct approval, and live run inspection with direct recovery.

## What Changes

This change implements steps 2 and 3 of the TUI port plan plus the one-chat-per-analysis decision:

1. **One chat per analysis (local server + client + TUI)**:
   - Add `GET /api/v1/analyses/:analysisId/conversation` on the local server backed by `ThreadStore.resolveConversationThread(analysisId, "local")`.
   - Refuse unknown thread ids on `POST {T}/chat`, `GET {T}/stream`, `GET {T}/agents`, `DELETE {T}/inbox/:messageId`, and `GET {T}/background` so no client can mint a new conversation thread id.
   - Remove the multi-session thread mutation routes (`PATCH {T}`, `DELETE {T}`, `POST {T}/restore`, `POST {T}/purge`), raise `API_VERSION` to 12, and remove the corresponding TUI session commands (`session.new`, `session.switch`, `session.rename`, `session.delete`, `session.restore`, `session.purge`) and `<leader>s`.
   - Update `resolveThreadId` and `inflexa chat` to resolve the canonical conversation through `GET {A}/conversation`.

2. **Common detail pane, analysis rail, compact tool status, direct card opens, and `@` references**:
   - Add a single keyboard-accessible detail pane that opens beside chat on wide terminals (`width >= size.breakpointWide`) replacing the right-side rail slot, and at full width on narrow terminals (`width < size.breakpointWide`). Closing it returns focus to the widget that opened it.
   - Streamline the sidebar into a compact analysis rail: active analysis and Local files, compact attention items (only when work needs action), clickable run navigation rows (semantic names, no duplicate step list), active transfers/packages/agents only when present. Move `USAGE` (`view.usage`) and `MODELS` out of the rail to the command palette, and remove the `SESSION` section.
   - Collapse completed tool calls into one disclosure per assistant turn and show one live tool status line while tools run. Surface failed, denied, or backgrounded calls directly. Keep compaction dividers hidden from chat.
   - Add direct open actions on chat plan cards and run cards into the detail pane, and one-action `@` referencing from file cards, plan views, and run/step views into the composer draft (preserving unsent text and returning focus to the composer).

3. **Plans and Runs in the detail pane**:
   - Replace the ASCII plan DAG in `PlanCardBlock` with a compact plan card (`View plan`, `Run plan` / `Open run`).
   - Add the Plan detail view in the detail pane with topologically grouped step rows (`L1`, `L2`, ...) at every width, step selection, open-step goals, template slots/script/source when available, collapsed grounding/caveats disclosures, and direct plan approval (`POST {A}/plans/:planId/approve`) that transitions straight into the Run detail view (with explicit handling for superseded plans, stale approvals, conflicts, and unavailable plans).
   - Add the Runs list and live Run detail view in the detail pane: semantic titles, active and failed step groups open by default, completed group collapsed by default, live step state updates preserving step selection, plan-plus-step join by `stepId`, step inspector (blocker, methods, files, on-request logs and usage, no step summaries), and recovery actions (direct `Resume`/`Hold`, direct `Answer`, direct `Cancel`, and draft-based `Diagnose / Retry in chat`).
   - Update the Design Gallery with exhibits for every new and changed component state.

## Out of Scope

- Steps 4 and 5 of the port plan: Local files + paged Results file viewer with text/table previews, and per-run Findings / Evidence view (a later lane).
- Data profile UI (stays hidden).
- Plan DAG graph view (removed).

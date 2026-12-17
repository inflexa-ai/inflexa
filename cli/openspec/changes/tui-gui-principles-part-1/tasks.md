# Tasks: tui-gui-principles-part-1

## 1. One chat per analysis (server, client, TUI)
- [ ] 1.1 Bump `API_VERSION` to 12 in `cli/src/api/server.ts`, remove multi-session wire types in `cli/src/api/conversation.ts`, add `GET /:analysisId/conversation`, refuse absent thread ids on thread chat/stream/agents/inbox/background routes, and remove `PATCH/DELETE/restore/purge` thread routes in `cli/src/server/routes/conversation.ts` (tests first in `conversation.test.ts`).
- [ ] 1.2 Add `fetchConversation` and remove `updateThread`/`deleteThread`/`restoreThread`/`purgeThread` in `cli/src/client/conversation.ts` (update `cli/src/client/test/conversation.test.ts`).
- [ ] 1.3 Update `cli/src/tui/hooks/thread.ts` and `cli/src/modules/harness/dev/chat.ts` to resolve the canonical conversation via `fetchConversation` without client-side UUID minting; remove multi-session commands (`session.new`, `session.switch`, `session.rename`, `session.delete`, `session.restore`, `session.purge`) from `cli/src/tui/commands.tsx`, remove `<leader>s` from `cli/src/tui/app.tsx`, and update/remove obsolete session command tests.

## 2. Client fetchers for plans, methods, and step artifacts
- [ ] 2.1 Add `fetchPlans`, `fetchPlan`, `approvePlan`, and `fetchRunMethods` to `cli/src/client/runs.ts` and `fetchArtifacts` to `cli/src/client/artifacts.ts` with client tests.

## 3. Compact tool status, quiet compaction, and direct card opens
- [ ] 3.1 Build `cli/src/tui/components/tool_status_block.tsx` (one live tool line, one collapsed disclosure per turn for completed calls, visible error/denied/background calls) and wire it into `cli/src/tui/layout/message_block.tsx`; hide `data-compaction` dividers from chat. Write render/unit tests first.
- [ ] 3.2 Replace `PlanCardBlock` ASCII DAG with compact plan card (`View plan`, `Run plan` / `Open run`, flagged-only grounding note); extend `RunCardBlock` with direct `Open run` action; extend `OpenableCardBlock` with `@` reference action. Write render tests first.

## 4. Common detail pane, composer `@` referencing, and analysis rail
- [ ] 4.1 Add `cli/src/tui/hooks/detail_pane.ts` (navigation stack, focus save/restore) and `appendDraftReference` helper; build `cli/src/tui/layout/detail_pane.tsx` responsive shell (beside chat at wide width, full width at narrow width). Write unit and render tests first.
- [ ] 4.2 Streamline `cli/src/tui/layout/sidebar.tsx` into the analysis rail (remove `SESSION`, `USAGE`, `MODELS`, and embedded `RunBlock`; add compact `ATTENTION` section and clickable semantic `RUNS` navigation rows); add `view.usage` command to `cli/src/tui/commands.tsx`; wire detail pane, card opens, `@` referencing, and focus choreography in `cli/src/tui/app.tsx` and `cli/src/tui/components/chat.tsx`.

## 5. Plans and Runs in the detail pane
- [ ] 5.1 Build `cli/src/tui/components/plan_layers.ts` (topological layer grouping) and `cli/src/tui/layout/plan_detail_pane.tsx` (layered selectable step rows, open goal + template slots/script/source, collapsed grounding & caveats disclosures, `Run plan` approval transitioning to Run view, superseded/stale/conflict/unavailable states). Write unit and render tests first.
- [ ] 5.2 Build `cli/src/tui/layout/run_detail_pane.tsx` (analysis runs list + live run detail with plan/step join, active & failed groups open by default, collapsed completed group, selection preservation across live updates, selected step inspector with blocker/methods/files/collapsed logs & usage, and recovery actions: Resume/Hold, Answer, Cancel, Diagnose/Retry in chat). Wire `plan.explore-steps` (`ctrl+g`) and `runs.show` (`<leader>r`) to open the detail pane. Write unit and render tests first.

## 6. Design gallery and verification
- [ ] 6.1 Update `cli/src/tui/layout/design_gallery.tsx` and `design_gallery_fixtures.ts` to replace plan DAG exhibits and showcase all new states (compact tool activity, plan card & layered steps, template detail, run detail & recovery, detail pane layouts).
- [ ] 6.2 Run `bun run format:file`, `bun run typecheck`, `bun run lint`, `bun run dupes`, and tests through `bell-labs permit --`, including light-theme contrast checks (`github-light`).

# Tasks

## 1. The page state of each report (Stonebraker: the query)

- [x] 1.1 `listThreads` joins the page to `cortex_report_versions` and `cortex_report_session_state`, and each thread carries `reportPage`. The outer statement orders the page again. Make sure with a thread-store test of each scenario of "listThreads gives the page state of each report", with a real Postgres.
- [x] 1.2 Export `ListedThread` and `ReportPageState` from the thread store module. Make sure that `tsc -p tsconfig.build.json` passes.

## 2. The ledger schema (Stonebraker: the migration)

- [x] 2.1 A migration adds `owner_kind` and `owner_id` to `cortex_artifacts` and `recorded_at` to `cortex_report_versions`, and gives each run row the owner `run` (its run stays in `source_run`) and each `input` row the owner `analysis`. Register it in `src/state/migrations/index.ts`. Make sure with a migration test of the backfill and of a run row that an old replica writes after the migration.
- [x] 2.2 `ArtifactRole` keeps `input`, `step_output`, and `step_summary`. Make sure that `tsc -p tsconfig.build.json` passes.

## 3. The session rows (Stonebraker: the queries)

- [x] 3.1 `upsertArtifacts` writes the owner `run`, and the owner `analysis` for an `input` row. `RegisterArtifactInput` admits an `input` row with no run and no step, or a step role with a run and a step. The single-row `upsertArtifact` has no caller, thus it goes. `upsertSessionArtifact` writes a `step_output` row with the owner of the write, and updates a conflicting row only when its owner is a thread or the analysis. Make sure with the scenarios "A run row keeps its run" and "A step registration replaces a session row".
- [x] 3.2 `queryArtifactPage` gives `ownerKind` and `threadId`. Make sure with the scenario "A session file gives its owner".
- [x] 3.3 `queryAnalysisArtifacts` selects the run rows and the `input` rows. Make sure with the scenario "A session file is not a member".
- [x] 3.4 `purgeThread` gives the rows of the erased threads to the owner `analysis`, scoped by the analysis, in its transaction. Make sure with the scenarios of "Hard delete gives the ledger rows of the subtree to the analysis".
- [x] 3.5 `deleteSessionArtifacts` (a list of paths) and `deleteSessionArtifactsUnder` (a list of folders) delete only session rows. Make sure with the scenario "The rows of a removed report folder".

## 4. The ledger write of each session file

- [x] 4.1 `withSessionLedger(pool, logger, notice)` in `src/workspace/session-files.ts` upserts the row with `write.owner`, logs a failure, then calls the notice of the host. It writes no row under `imports/`. Make sure with the scenarios of "Each session file has a ledger row" and with the clone test through the real clone tool.
- [x] 4.2 `assembleCoreRuntime` gives the wrapper to each consumer of `syncSessionFile`. Make sure with the assembly test of a `write_file` write with no bound notice.
- [x] 4.3 The record tool deletes the ledger row of each derived table that its prune removed or found absent. Make sure with the scenario "A derived table that the report does not bind".

## 5. Close

- [x] 5.1 Run `bun run typecheck`, `bun run lint`, and the changed test files through `bell-labs permit --`.

## 6. The owner redo (decision C115)

- [x] 6.1 Remove the role `session_output` and the column `source_thread` from the change, and give the owner as tasks 2 to 4 say.

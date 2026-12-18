# Tasks

## 1. Database Migration and State Layer (Stonebraker)

- [x] 1.1 Add versioned Postgres migration creating `cortex_run_launch_intents` (with a required `owner_executor_id`) referencing `cortex_runs(run_id) ON DELETE CASCADE`, add the owner-scoped state helpers (`saveRunLaunchIntent`, `deleteRunLaunchIntent`, `deleteRunLaunchIntents`, `abortRunLaunchIntent`, `queryRunWorkflowExists`, `listResolvedRunLaunchIntents`, `failExhaustedRunLaunchIntents`, `failCorruptRunLaunchIntents`, `claimPendingRunLaunchIntents`) in `harness/src/state/runs.ts` (and export via `src/state/index.ts` and `src/index.ts`), and update `reconcileOrphanedRuns` to exclude runs holding a `cortex_run_launch_intents` row of any executor. Verify with Postgres tests in `harness/src/state/test/reconcile-orphaned-runs.test.ts` covering migration, CRUD, cascade delete, resolved-intent listing, owner isolation, and orphan exclusion.

## 2. Launch Path, Workflow Backup Cleanup, and Boot Recovery

- [x] 2.1 Persist `ExecuteAnalysisInput` via `saveRunLaunchIntent` after `RunAuthorizer.authorize` and before `runLauncher.launch` in `harness/src/tools/execute-analysis.ts` (`launchReservedRun`), compensating if intent save fails and deleting the intent on launch success or failure compensation; also best-effort delete the intent inside `validateAndInit` in `harness/src/workflows/execute-analysis.ts`. Verify with tests covering normal launch cleanup, intent-save failure compensation, and workflow-entry cleanup.
- [x] 2.2 Implement `resumePendingRunLaunches` and wire it in `harness/src/runtime/boot.ts` after `launchDbos` and before `reconcileOrphanedRuns`, reusing existing `runtime.executeAnalysis` and `deps.core.conversation.runLauncher` (no new `BootHarnessDeps` field). Verify with tests in `harness/src/state/test/reconcile-orphaned-runs.test.ts` (or `harness/src/runtime/test/`) proving boot resumption under original `runId`, emit-then-delete when `dbos.workflow_status` already exists, idempotent duplicate boot, corrupt-intent failure isolation without bricking boot, the revoke of each run that the boot fails, and that a boot never touches the intents of another executor.

## 3. Stale Comment Fix and Subsystem Verification

- [x] 3.1 Fix the stale ENOENT comment in `harness/src/execution/reconcile-manifest.ts:285-286` (without touching `src/tools/script/` or `src/lib/host-workers.ts`), format changed `src/` files with `bun run format:file`, and verify `tsc -p tsconfig.build.json`, lint, typecheck, and changed harness tests pass.

# Proposal

## Why

Issue #623 and the `SIGKILL` crash-recovery suite (`inflexa#1076`, PR #1090) demonstrated that a host crash between `cortex_runs` reservation/authorization and `DBOS.startWorkflow` strands the run at `running` with no workflow row and missing provenance records. In addition, `harness/src/execution/reconcile-manifest.ts` carries a stale comment that contradicts its ENOENT drop behavior.

## What Changes

- Add Postgres migration creating `cortex_run_launch_intents(run_id, input_json, created_at)` keyed by `cortex_runs(run_id) ON DELETE CASCADE`.
- Persist post-authorization `ExecuteAnalysisInput` (carrying `RunSession`, never `RequestSession`) into `cortex_run_launch_intents` before `runLauncher.launch` in `harness/src/tools/execute-analysis.ts`, and delete it on launch success, launch-failure compensation, and `executeAnalysis` `validateAndInit`.
- Add `resumePendingRunLaunches` to `bootHarness` (`harness/src/runtime/boot.ts`) after `launchDbos` and before `reconcileOrphanedRuns` so any authorized run interrupted before DBOS workflow insertion resumes under its exact original `runId`.
- Update `reconcileOrphanedRuns` to skip runs holding a pending launch intent, and fix the stale ENOENT comment in `harness/src/execution/reconcile-manifest.ts:285-286`.

## Capabilities

### Modified Capabilities

- `harness-durable-runtime`: Add boot step `resumePendingRunLaunches` after `launchDbos` and before `reconcileOrphanedRuns` to recover post-authorization runs killed before DBOS workflow start.
- `run-state-persistence`: Add `cortex_run_launch_intents` table and state helpers (`saveRunLaunchIntent`, `deleteRunLaunchIntent`, `listPendingRunLaunchIntents`, `pruneTerminalRunLaunchIntents`).

## Impact

- `harness/src/state/migrations/*`, `harness/src/state/runs.ts`, `harness/src/state/index.ts`, `harness/src/tools/execute-analysis.ts`, `harness/src/workflows/execute-analysis.ts`, `harness/src/runtime/boot.ts`, `harness/src/execution/reconcile-manifest.ts`, `harness/src/index.ts`, and tests.
- Zero overlap with `harness/src/tools/script/` and `harness/src/lib/host-workers.ts`.

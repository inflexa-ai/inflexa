# Design

## Context

This subsystem change is part of the unified design and Responsibility Map for issue #623 in `cli/openspec/changes/provenance-robustness/design.md`. Refer to that document for the complete cross-subsystem architecture, Responsibility Map (Rules R1 and R8), Access/Copies/Concurrency tables, and resolved C318 decisions.

## Goals / Non-Goals

**Goals:**
- Close the post-authorization launch window (`authorize` succeeded → `SIGKILL` → before `DBOS.startWorkflow`) host-agnostically so both local CLI and managed Cortex hosts resume the run under its exact original `runId` on boot.
- Keep `RequestSession` strictly non-serialized (`cortex_run_launch_intents` stores only `ExecuteAnalysisInput` with `RunSession`, the exact shape `DBOS.startWorkflow` already serializes into `dbos.workflow_status.inputs`).
- Ensure multi-replica idempotency (DBOS deduplicates by `workflowID = run_id`) and ensure corrupt intent rows fail only that run rather than bricking `bootHarness`.
- Correct the stale ENOENT comment in `harness/src/execution/reconcile-manifest.ts:285-286`.

**Non-Goals:**
- Recovering crashes before `cortex_run_launch_intents` commits (between `insertRun` and `saveRunLaunchIntent` committing); those remain handled by `reconcileOrphanedRuns` after `ORPHANED_RUN_GRACE_MS` (and synchronous `saveRunLaunchIntent` failures compensate immediately).
- Modifying `harness/src/tools/script/` or `harness/src/lib/host-workers.ts`.

## Decisions

1. **Outbox table `cortex_run_launch_intents`:** `run_id TEXT PRIMARY KEY CHECK (length(run_id) > 0) REFERENCES cortex_runs(run_id) ON DELETE CASCADE`, `input_json JSONB NOT NULL CHECK (jsonb_typeof(input_json) = 'object')`, `approval_json JSONB CHECK (approval_json IS NULL OR jsonb_typeof(approval_json) = 'object')`, `owner_executor_id TEXT NOT NULL DEFAULT ''`, `attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0)`, `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`, `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`. Separate table keeps `cortex_runs` lean and drops the intent row as soon as the workflow starts.
2. **Write-before-launch, atomic failure compensation, delete-after-launch + workflow-entry backup:** Both `launchReservedRun` (`execute-analysis.ts`) and `triggerAnalysisRun` (`cli/src/modules/harness/dev/run.ts`) persist the intent (with `owner_executor_id` and, for `approvePlan`, `approval_json`) immediately before `runLauncher.launch`, delete it after `runLauncher.launch` returns (and in `validateAndInit` as backup), and on `runLauncher.launch` throw atomically delete the intent + mark `cortex_runs` `failed` in ONE transaction (`abortRunLaunchIntent`) BEFORE calling `RunAuthorizer.revoke` (skipping revocation if the DB transaction fails so boot recovery never launches a revoked mandate).
3. **Boot ordering & multi-replica safe claiming (`bootHarness`):** Run `resumePendingRunLaunches` immediately after `launchDbos` and immediately before `reconcileOrphanedRuns`, reusing existing `runtime.workflows.executeAnalysis`, `deps.core.conversation.runLauncher`, `deps.dbos.executorId`, and `deps.core.provenance` with no new `BootHarnessDeps` field. Runs one combined `pruneResolvedRunLaunchIntents` DELETE (idempotently recovering any `approve-plan` provenance event on running rows), atomically fails exhausted/expired intents (`attempts >= 5` or age `>= 10 min`), and claims eligible intents in bounded batches (`LIMIT 50`) using `FOR UPDATE OF li SKIP LOCKED`, `NOT EXISTS (dbos.workflow_status)`, and foreign-replica grace (`15s`; same executor recovers immediately).
4. **Failure isolation & bounded retries at boot:** Corrupt `input_json` rows are batch-failed and deleted in one transaction so boot always converges; transient DBOS launch failures increment `attempts` until the bounded recovery ceiling (`attempts >= 5` or age `>= 10 min`), after which the run is failed and the active-plan slot freed.

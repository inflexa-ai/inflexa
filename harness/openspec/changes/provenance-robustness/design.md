# Design

## Context

This subsystem change is part of the unified design and Responsibility Map for issue #623 in `cli/openspec/changes/provenance-robustness/design.md`. Refer to that document for the complete cross-subsystem architecture, Responsibility Map (Rules R1, R8, and R11), Access/Copies/Concurrency tables, and resolved C318 and C330 decisions.

## Goals / Non-Goals

**Goals:**
- Close the post-authorization launch window (`authorize` succeeded → `SIGKILL` → before `DBOS.startWorkflow`) host-agnostically so both local CLI and managed Cortex hosts resume the run under its exact original `runId` on boot.
- Keep `RequestSession` strictly non-serialized (`cortex_run_launch_intents` stores only `ExecuteAnalysisInput` with `RunSession`, the exact shape `DBOS.startWorkflow` already serializes into `dbos.workflow_status.inputs`).
- Give each intent one owner: the executor that wrote it, the same rule that DBOS obeys for its own workflows. Ensure corrupt intent rows fail only that run rather than bricking `bootHarness`.
- Correct the stale ENOENT comment in `harness/src/execution/reconcile-manifest.ts:285-286`.

**Non-Goals:**
- Recovering crashes before `cortex_run_launch_intents` commits (between `insertRun` and `saveRunLaunchIntent` committing); those remain handled by `reconcileOrphanedRuns` after `ORPHANED_RUN_GRACE_MS` (and synchronous `saveRunLaunchIntent` failures compensate immediately).
- Recovering the intents of an executor that never boots again under its executor id. DBOS leaves the workflows of such an executor, and the intents stay with them.
- Modifying `harness/src/tools/script/` or `harness/src/lib/host-workers.ts`.

## Decisions

1. **Outbox table `cortex_run_launch_intents`:** `run_id TEXT PRIMARY KEY CHECK (length(run_id) > 0) REFERENCES cortex_runs(run_id) ON DELETE CASCADE`, `input_json JSONB NOT NULL CHECK (jsonb_typeof(input_json) = 'object')`, `approval_json JSONB CHECK (approval_json IS NULL OR jsonb_typeof(approval_json) = 'object')`, `owner_executor_id TEXT NOT NULL CHECK (length(owner_executor_id) > 0)`, `attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0)`, `created_at TIMESTAMPTZ(3) NOT NULL DEFAULT NOW()`, index `(owner_executor_id, created_at, run_id)`. Separate table keeps `cortex_runs` lean and drops the intent row as soon as the workflow starts.
2. **Write-before-launch, atomic failure compensation, delete-after-launch + workflow-entry backup:** Both `launchReservedRun` (`execute-analysis.ts`) and `triggerAnalysisRun` (`cli/src/modules/harness/dev/run.ts`) persist the intent (with `owner_executor_id` and, for `approvePlan`, `approval_json`) immediately before `runLauncher.launch`, delete it after `runLauncher.launch` returns (and in `validateAndInit` as backup), and on `runLauncher.launch` throw atomically delete the intent + mark `cortex_runs` `failed` in ONE statement (`abortRunLaunchIntent`) BEFORE calling `RunAuthorizer.revoke` (skipping revocation if the DB statement fails so boot recovery never launches a revoked mandate). When the abort finds a workflow row (a start that threw after its row committed), `launchReservedRun` treats the run as started: it emits the approval and deletes the intent.
3. **Owner-only boot recovery (`bootHarness`, C330):** Run `resumePendingRunLaunches` immediately after `launchDbos` and immediately before `reconcileOrphanedRuns`, reusing existing `runtime.workflows.executeAnalysis`, `deps.core.conversation.runLauncher`, `deps.core.conversation.runAuthorizer`, `deps.dbos.executorId`, and `deps.core.provenance` with no new `BootHarnessDeps` field. Each query reads only the intents of `deps.dbos.executorId`. The pass lists the resolved intents, emits each persisted `approve-plan`, and then deletes the batch; fails exhausted/expired intents (`attempts >= 5` or age `>= 10 min`) and revokes their sessions; and claims eligible intents in bounded batches (`LIMIT 50`) using `FOR UPDATE OF li SKIP LOCKED` and `NOT EXISTS (dbos.workflow_status)`. There is no lease, no peer grace, and no takeover of the intent of a different executor. `reconcileOrphanedRuns` treats an intent of any executor and of any age as protection for its run.
4. **Failure isolation & bounded retries at boot:** Corrupt `input_json` rows are batch-failed and deleted in one statement so boot always converges; transient DBOS launch failures increment `attempts` until the bounded recovery ceiling (`attempts >= 5` or age `>= 10 min`), after which the run is failed, its session revoked, and the active-plan slot freed.
5. **Residual (DB-40):** no client-side query timeout wraps `DBOS.startWorkflow` (the pool bounds only the connection acquire), thus the start throws only after its own statement ends. The abort reads `dbos.workflow_status` under READ COMMITTED before it fails the run. One window remains: a connection loss during the commit of the workflow row, where the server finishes the commit after the abort read. The run is then `failed` and its session revoked while the workflow starts. The window needs a connection loss at the commit, and no fence closes it without a claim generation that DBOS does not carry.

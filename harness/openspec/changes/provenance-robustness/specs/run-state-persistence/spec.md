# Spec Delta

## ADDED Requirements

### Requirement: Durable post-authorization run launch intents

A versioned Postgres migration MUST create `cortex_run_launch_intents` with:
`run_id` (`TEXT PRIMARY KEY CHECK (length(run_id) > 0) REFERENCES cortex_runs(run_id) ON DELETE CASCADE`),
`input_json` (`JSONB NOT NULL CHECK (jsonb_typeof(input_json) = 'object')`),
`approval_json` (`JSONB CHECK (approval_json IS NULL OR jsonb_typeof(approval_json) = 'object')`),
`owner_executor_id` (`TEXT NOT NULL CHECK (length(owner_executor_id) > 0)`),
`attempts` (`INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0)`), and
`created_at` (`TIMESTAMPTZ(3) NOT NULL DEFAULT NOW()`), indexed by
`(owner_executor_id, created_at, run_id)`.

An intent MUST belong to the executor that wrote it, the same rule that DBOS
obeys for its own workflows. Only the boot of the owner executor MUST resume,
fail, or delete the intent. An intent of any executor MUST protect its run from
orphan reconciliation. An executor MUST NOT take over the intent of a different
executor: a host that never comes back under its executor id leaves its intents,
the same as it leaves its DBOS workflows.

`input_json` MUST store only the post-authorization `ExecuteAnalysisInput`
carrying a `RunSession` (the same input shape DBOS serializes into
`dbos.workflow_status.inputs`) and MUST NEVER serialize a `RequestSession`.
`saveRunLaunchIntent` MUST sanitize NUL (`\u0000`) characters before writing JSONB.

The state module MUST export:

- `saveRunLaunchIntent(pool, runId, input, opts)`, where `opts.ownerExecutorId`
  is required,
- `deleteRunLaunchIntent(pool, runId, opts?)` (supporting `{ onlyWithoutApproval?: boolean }`
  so workflow backup cleanup preserves unemitted `approval_json`),
- `deleteRunLaunchIntents(pool, runIds)` (one statement for a batch),
- `abortRunLaunchIntent(pool, runId, error)` (joining `FROM removed` and guarding
  `NOT EXISTS (dbos.workflow_status)` so a post-commit launch exception never
  fails a live workflow or revokes its mandate),
- `queryRunWorkflowExists(pool, runId)`,
- `listResolvedRunLaunchIntents(pool, executorId)` (the intents of the executor
  whose run is terminal or has a `dbos.workflow_status` row, oldest first),
- `failExhaustedRunLaunchIntents(pool, { executorId, ... })` (giving each failed
  run with the input of its intent),
- `failCorruptRunLaunchIntents(pool, runIds, error)` (joining `FROM removed` and
  guarding `NOT EXISTS (dbos.workflow_status)`), and
- `claimPendingRunLaunchIntents(pool, { executorId, ... })` (only the intents of
  the executor, joining `cortex_runs` where `status = 'running'`, excluding
  existing `dbos.workflow_status` rows, honoring the attempt and expiry ceilings,
  and locking with `FOR UPDATE OF li SKIP LOCKED`).

Every post-authorization launch path (`launchReservedRun` in
`tools/execute-analysis.ts` and direct embedder launch paths) MUST persist the
launch intent (with `ownerExecutorId` and optional `approval` metadata carrying
optional pseudonymous `actorId`) immediately after `RunAuthorizer.authorize` and
before `runLauncher.launch`, compensating (revoking authorization and marking the
run `failed`) if intent persistence fails, atomically aborting the intent and
failing `cortex_runs` BEFORE revoking authorization on `runLauncher.launch`
failure (skipping revocation if the DB abort fails, a workflow already exists,
or the intent/run was already consumed), emitting `approve-plan` BEFORE deleting
the launch intent on the live approval path, and deleting non-approval intents
inside `executeAnalysis` `validateAndInit` with `{ onlyWithoutApproval: true }`.
When `runLauncher.launch` throws and the abort finds a `dbos.workflow_status`
row, the launch path MUST treat the run as started: it MUST emit the approval
and delete the intent.

#### Scenario: Launch intent persists before workflow start and clears after launch

- **GIVEN** a reserved `cortex_runs` row and a minted `RunSession`
- **WHEN** `saveRunLaunchIntent` runs before `runLauncher.launch`
- **THEN** `cortex_run_launch_intents` holds the `run_id`, `ExecuteAnalysisInput` JSONB payload, `owner_executor_id`, and optional `approval_json`
- **AND** once `runLauncher.launch` succeeds, the launch path emits the persisted approval (if any) and then deletes the intent row
- **AND** when `executeAnalysis` enters `validateAndInit` first, it deletes the intent row only when `approval_json IS NULL`, thus an unemitted approval stays for the launch path or the next boot of the owner

#### Scenario: Deleting a run cascades its launch intent

- **GIVEN** a `cortex_runs` row with a pending `cortex_run_launch_intents` row
- **WHEN** the `cortex_runs` row is deleted
- **THEN** the `cortex_run_launch_intents` row is removed automatically by `ON DELETE CASCADE`

#### Scenario: Terminal and already-launched intents are excluded from claim and listed for the owner

- **GIVEN** `cortex_run_launch_intents` rows of one executor whose `cortex_runs` row is `completed`/`failed` or whose `dbos.workflow_status` row already exists
- **WHEN** `claimPendingRunLaunchIntents` and `listResolvedRunLaunchIntents` run for that executor
- **THEN** `claimPendingRunLaunchIntents` omits them and `listResolvedRunLaunchIntents` gives them with `hasWorkflow` and `approvalJson` for post-launch approval recovery
- **AND** the rows stay until `deleteRunLaunchIntents` removes them

#### Scenario: An intent of a different executor is not touched

- **GIVEN** a pending, exhausted, or resolved launch intent whose `owner_executor_id` names executor A
- **WHEN** the boot of executor B runs `claimPendingRunLaunchIntents`, `failExhaustedRunLaunchIntents`, and `listResolvedRunLaunchIntents`
- **THEN** none of them gives, changes, or deletes the intent of executor A
- **AND** `reconcileOrphanedRuns` does not fail the run of that intent

#### Scenario: An empty owner is refused

- **GIVEN** a launch intent with an empty `owner_executor_id`
- **WHEN** `saveRunLaunchIntent` writes it
- **THEN** the `CHECK (length(owner_executor_id) > 0)` constraint refuses the row

#### Scenario: Launch failure aborts intent and run atomically before revoking authorization

- **GIVEN** a saved launch intent where `runLauncher.launch` throws
- **WHEN** `abortRunLaunchIntent` runs
- **THEN** the intent row is deleted and `cortex_runs.status` transitions to `failed` in one atomic statement when still `running`, returning `true`
- **AND** `RunAuthorizer.revoke` runs only when `abortRunLaunchIntent` returns `ok(true)`

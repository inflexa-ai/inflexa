# Spec Delta

## ADDED Requirements

### Requirement: Durable post-authorization run launch intents

A versioned Postgres migration MUST create `cortex_run_launch_intents` with:
`run_id` (`TEXT PRIMARY KEY CHECK (length(run_id) > 0) REFERENCES cortex_runs(run_id) ON DELETE CASCADE`),
`input_json` (`JSONB NOT NULL CHECK (jsonb_typeof(input_json) = 'object')`),
`approval_json` (`JSONB CHECK (approval_json IS NULL OR jsonb_typeof(approval_json) = 'object')`),
`owner_executor_id` (`TEXT NOT NULL DEFAULT ''`),
`attempts` (`INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0)`),
`created_at` (`TIMESTAMPTZ NOT NULL DEFAULT NOW()`), and
`updated_at` (`TIMESTAMPTZ NOT NULL DEFAULT NOW()`), indexed by `(created_at, run_id)`.

`input_json` MUST store only the post-authorization `ExecuteAnalysisInput`
carrying a `RunSession` (the same input shape DBOS serializes into
`dbos.workflow_status.inputs`) and MUST NEVER serialize a `RequestSession`.
`saveRunLaunchIntent` MUST sanitize NUL (`\u0000`) characters before writing JSONB.

The state module MUST export `saveRunLaunchIntent(pool, runId, input, opts?)`,
`deleteRunLaunchIntent(pool, runId)`, `abortRunLaunchIntent(pool, runId, error)`,
`pruneResolvedRunLaunchIntents(pool)`, `failExhaustedRunLaunchIntents(pool, opts?)`,
`failCorruptRunLaunchIntents(pool, runIds, error)`, and
`claimPendingRunLaunchIntents(pool, opts?)` (joining `cortex_runs` where
`status = 'running'`, excluding existing `dbos.workflow_status` rows, honoring
attempt/expiry ceilings and peer-executor grace, and locking with
`FOR UPDATE OF li SKIP LOCKED`).

Every post-authorization launch path (`launchReservedRun` in
`tools/execute-analysis.ts` and direct embedder launch paths) MUST persist the
launch intent (with `ownerExecutorId` and optional `approval` metadata)
immediately after `RunAuthorizer.authorize` and before `runLauncher.launch`,
compensating (revoking authorization and marking the run `failed`) if intent
persistence fails, atomically aborting the intent and failing `cortex_runs`
BEFORE revoking authorization on `runLauncher.launch` failure (skipping
revocation if the DB abort fails or the run is no longer `running`), and
deleting the intent on launch success and inside `executeAnalysis`
`validateAndInit`.

#### Scenario: Launch intent persists before workflow start and clears after launch

- **GIVEN** a reserved `cortex_runs` row and a minted `RunSession`
- **WHEN** `saveRunLaunchIntent` runs before `runLauncher.launch`
- **THEN** `cortex_run_launch_intents` holds the `run_id`, `ExecuteAnalysisInput` JSONB payload, `owner_executor_id`, and optional `approval_json`
- **AND** once `runLauncher.launch` succeeds (or `executeAnalysis` enters `validateAndInit`), the intent row is deleted

#### Scenario: Deleting a run cascades its launch intent

- **GIVEN** a `cortex_runs` row with a pending `cortex_run_launch_intents` row
- **WHEN** the `cortex_runs` row is deleted
- **THEN** the `cortex_run_launch_intents` row is removed automatically by `ON DELETE CASCADE`

#### Scenario: Terminal and already-launched intents are excluded from claim and pruned in one statement

- **GIVEN** `cortex_run_launch_intents` rows whose `cortex_runs` row is `completed`/`failed` or whose `dbos.workflow_status` row already exists
- **WHEN** `claimPendingRunLaunchIntents` and `pruneResolvedRunLaunchIntents` run
- **THEN** `claimPendingRunLaunchIntents` omits them and `pruneResolvedRunLaunchIntents` deletes them in one statement, returning `hasWorkflow` and `approvalJson` for post-launch approval recovery

#### Scenario: Launch failure aborts intent and run atomically before revoking authorization

- **GIVEN** a saved launch intent where `runLauncher.launch` throws
- **WHEN** `abortRunLaunchIntent` runs
- **THEN** the intent row is deleted and `cortex_runs.status` transitions to `failed` in one atomic statement when still `running`, returning `true`
- **AND** `RunAuthorizer.revoke` runs only when `abortRunLaunchIntent` returns `ok(true)`

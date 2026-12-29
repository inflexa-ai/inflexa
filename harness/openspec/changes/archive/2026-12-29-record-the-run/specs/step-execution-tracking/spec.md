## MODIFIED Requirements

### Requirement: Step execution query helpers

`src/state/step-executions.ts` MUST export, each taking a `Querier` first and
returning `ResultAsync<…, DbError>`:

- `seedStepExecutions(pool, rows)`: inserts many rows in one statement with `status="pending"` and `started_at=NULL`, using `ON CONFLICT (run_id, step_id) DO NOTHING` (see the run-start seeding requirement). Each row carries `{ runId, stepId, analysisId, wave, agentId }`. It inserts nothing for a run whose row is not `running` (see "A run that ended gets no step row").
- `endOpenSteps(pool, runId, { reason, failed? })`: ends each row of the run that has no end, in one conditional statement, and gives the steps that it ended with their agent and their status. A `pending` row becomes `skipped`. A `running` row becomes `failed` when `failed` names its step, else `canceled`. It writes `completed_at`, and for a `running` row a `duration_ms` from `started_at` (NULL when `started_at` is NULL) and `reason` in `error`. The writer that ends a run calls it in the transaction of its write (see the run-cancellation and the workflow-failure-lifecycle capabilities).
- `endOpenStepsOfRun(pool, { runId, analysisId }, end)`: `endOpenSteps` in a transaction of its own that holds the lock of the run row, for a caller that writes no row of the run.
- `insertStepExecution(pool, { runId, stepId, analysisId, wave, agentId, childWorkflowId? })`: inserts with `status="running"` and `started_at` using `ON CONFLICT (run_id, step_id) DO UPDATE`. It does not change a row that has a `completed_at`, and it writes nothing for a run whose row is not `running`.
- `updateStepExecution(pool, runId, stepId, { status, durationMs?, error?, attempts?, lastErrorClass?, blockedReason?, finishReason?, hitMaxSteps? })`: builds the SET clause dynamically so retries bump telemetry without clobbering timing; stamps `completed_at` only for non-`running` statuses; binds `hit_max_steps` as an integer; writes `blocked_reason` when `blockedReason` is supplied. It does not change a row that has a `completed_at`, and it gives whether the row changed.
- `queryStepsByRun(pool, runId)`: returns all rows for a run ordered by `wave`, then `started_at` with an explicit `NULLS LAST` (unstarted steps trail started ones within a wave), then `step_id` as a deterministic tiebreaker for the all-NULL pending group.
- `countStepsByRuns(pool, analysisId, runIds)`: gives `{ runId, doneSteps, runningSteps, totalSteps }` for each run of the list that has a row, in one statement. `doneSteps` counts the `completed` rows, `runningSteps` the `running` rows, and `totalSteps` each row of the run, the `synthesis` row included. A run with no row has no entry. An empty list gives `[]` and sends no statement.

There MUST be NO `queryStepByChildWorkflowId` helper — the `(child_workflow_id)`
index exists for future lookups but no query-by-child-workflow-id helper is
shipped.

#### Scenario: Query steps for a run

- **WHEN** `queryStepsByRun(pool, "run-1")` is called
- **THEN** all step rows for that run are returned, ordered by `wave`, then `started_at` NULLS LAST, then `step_id`

#### Scenario: Pending rows order deterministically within a wave

- **GIVEN** a wave holding one `running` row and two seeded `pending` rows
- **WHEN** `queryStepsByRun` is called
- **THEN** the `running` row precedes the `pending` rows, and the `pending` rows are ordered by `step_id`

#### Scenario: Upsert on re-execution

- **WHEN** a caller runs `insertStepExecution` for a `(run_id, step_id)` that already has a row with no `completed_at` (for example, a child that stopped before DBOS recorded its first step)
- **THEN** the row is updated with the new `wave`, `agent_id`, `status`, `started_at`, and `child_workflow_id`, and with `duration_ms` and `error` as NULL

#### Scenario: updateStepExecution writes a blocker reason

- **WHEN** `updateStepExecution(pool, runId, stepId, { status: "blocked", blockedReason: "reference genome not in ref store" })` is called
- **THEN** the row reaches `status="blocked"`, `blocked_reason` carries the reason, and `completed_at` is stamped

#### Scenario: The running settle touches only running rows

- **GIVEN** a run with one `running` row and one `completed` row
- **WHEN** `endOpenSteps(pool, runId, { reason: "external_cancel" })` is called
- **THEN** the `running` row becomes `canceled`, with `completed_at`, `duration_ms`, and `error` = `"external_cancel"`, and the call gives this step only
- **AND** the `completed` row does not change

#### Scenario: The open rows of a run that ended by itself

- **GIVEN** a run with one `pending` row and two `running` rows, `a` and `b`
- **WHEN** `endOpenSteps(pool, runId, { reason, failed: ["a"] })` is called
- **THEN** the `pending` row is `skipped` with no `error`, `a` is `failed`, and `b` is `canceled`

#### Scenario: Count the steps of each run of a list

- **GIVEN** run `r1` of analysis `a1` with two `completed` rows, one `running` row, and two `pending` rows, and run `r2` with no row
- **WHEN** `countStepsByRuns(pool, "a1", ["r1", "r2"])` is called
- **THEN** it gives one entry, `{ runId: "r1", doneSteps: 2, runningSteps: 1, totalSteps: 5 }`

## ADDED Requirements

### Requirement: A step row ends one time

The first terminal write of a step row MUST win. After it, no write changes the status, the `completed_at`, the error, or the models of the row. A writer MUST count the outcome of a step only when its own write ended the row.

#### Scenario: A cancel ends the row before the last write of the step

- **GIVEN** a `running` step whose run is canceled, thus its row is `canceled`
- **WHEN** the step does its last write with the status `completed`
- **THEN** the row stays `canceled`, with the reason of the cancel, and the step records no outcome metric

#### Scenario: A cancel ends the row before the first write of the step

- **GIVEN** a `pending` step whose run is canceled, thus its row is `skipped`
- **WHEN** the step writes its start
- **THEN** the row stays `skipped`, with no `started_at`

#### Scenario: A late reply of a model

- **GIVEN** a step whose row has an end
- **WHEN** the write of the models of a late reply comes
- **THEN** the models of the row do not change

#### Scenario: A step whose process died in a run that goes on

- **GIVEN** a step whose child workflow failed before its last write, thus its row is `running`
- **WHEN** the run ends by itself
- **THEN** the row of the step is `failed` when the row of the run ends, and no row of the run is open

### Requirement: A run that ended gets no step row

The seed of the steps and the first write of a step MUST insert a row only for a run whose row is `running`, and they MUST NOT pass the end of the run: one of the two waits for the other. Thus a run that ended has no open step, also when a write of a step was on its way at the end.

#### Scenario: The end of the run comes first

- **GIVEN** a transaction that ends a run and did not commit
- **WHEN** the seed or the first write of a step comes
- **THEN** the write waits for the commit, and then it inserts nothing

#### Scenario: The write of the step comes first

- **GIVEN** a seed or a first write of a step that did not commit
- **WHEN** a writer ends the run
- **THEN** the end waits for the commit, and then it ends the new rows

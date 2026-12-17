# run-retry Specification

## Purpose
TBD - created by archiving change turn-references-and-run-retry. Update Purpose after archive.

## Requirements

### Requirement: `cortex_runs` records the failed run that a retry run replaces

A versioned migration MUST add a nullable `retried_from_run_id TEXT REFERENCES cortex_runs(run_id) ON DELETE SET NULL` column and a partial index on `retried_from_run_id` where it is not null to `cortex_runs`. `CortexRunRow` MUST expose `retriedFromRunId: string | null`, and all `src/state/runs.ts` reads and inserts MUST include it.

#### Scenario: A retried run persists its link to the failed run

- **GIVEN** a failed run `r-failed` in `cortex_runs`
- **WHEN** a retry run `r-retry` is inserted with `retriedFromRunId: "r-failed"`
- **THEN** `queryRun(pool, "r-retry")` returns `retriedFromRunId === "r-failed"`
- **AND** non-retry runs return `retriedFromRunId === null`

### Requirement: `CoreRuntime.retryRun` validates failed-run preconditions before launching

`retryRun(deps, input)` (bound as `CoreRuntime.retryRun` and exported from the package root) MUST validate the scope (`scope_refused`), require the target run to exist in `analysisId` (`run_not_found`), have `status === "failed"` (`run_not_failed`), and have a non-null `planId` (`run_has_no_plan`), without throwing or calling a model.

#### Scenario: Retrying a non-failed run is refused

- **GIVEN** a run `r-1` with status `completed` (or `running`, `partial`, `canceled`)
- **WHEN** a person calls `retryRun` on `r-1`
- **THEN** the result is `err({ type: "run_not_failed", runId: "r-1", status })`
- **AND** no new run row is inserted and no authorization occurs

#### Scenario: Retrying a run from another analysis is refused as not found

- **GIVEN** a failed run `r-1` belonging to analysis `a2`
- **WHEN** a person calls `retryRun` under analysis `a1`
- **THEN** the result is `err({ type: "run_not_found", runId: "r-1" })`

### Requirement: `CoreRuntime.retryRun` launches a linked run under caller authorization without duplicating UI prose

`retryRun` MUST enforce thread ownership (`thread_not_found` or `not_thread_owner` when `input.threadId` is given; when omitted, reuse `run.threadId` only if live in `analysisId` and owned by the caller, else no thread). It MUST launch the same `planId` via `launchPlanRun` with `retriedFromRunId: input.runId`, caller `identity`/`auth`, and provenance `run-retry`, returning `plan_already_running` if an active run exists, and appending no synthetic chat prose.

#### Scenario: Retrying a failed run starts a new linked run under caller authorization

- **GIVEN** a failed run `r-1` of plan `pln-0000000a` in analysis `a1`
- **WHEN** a person calls `retryRun` with `{ analysisId: "a1", projectId: "p1", runId: "r-1", threadId: "t1", identity, auth }`
- **THEN** `RunAuthorizer.authorize` is called with the caller's `auth` and scope
- **AND** a new run `r-2` starts with the same plan `pln-0000000a` and `retriedFromRunId === "r-1"`
- **AND** the result is `ok({ runId: "r-2", retriedFromRunId: "r-1", planId: "pln-0000000a" })`
- **AND** no synthetic chat message is appended to `t1`

#### Scenario: Retrying a run without explicit threadId never subscribes another user's private thread

- **GIVEN** a failed run `r-1` originally launched from user `u-1`'s thread `t-1`
- **WHEN** user `u-2` calls `retryRun` on `r-1` without specifying `threadId`
- **THEN** a new run starts linked to `r-1` with `threadId: null`
- **AND** `t-1` receives no subscription

#### Scenario: Authorization refusal fails the reserved run cleanly

- **GIVEN** a `RunAuthorizer` that refuses authorization
- **WHEN** a person calls `retryRun` on a failed run `r-1`
- **THEN** `retryRun` returns `not_authorized` (or `suspended`)
- **AND** the reserved run row is marked `failed` so the active-plan slot is not leaked

#### Scenario: Existing active run returns plan_already_running refusal

- **GIVEN** a failed run `r-1` of plan `pln-0000000a` and an already-running run `r-active` of `pln-0000000a`
- **WHEN** a person calls `retryRun` on `r-1`
- **THEN** the result is `err({ type: "plan_already_running", planId: "pln-0000000a", activeRunId: "r-active" })`
- **AND** no third run row is inserted

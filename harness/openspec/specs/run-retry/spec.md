# run-retry Specification

## Purpose
A person retries a run that ended without a full result (`failed`, `partial`, or `canceled`) with the same plan and no model call. The retry is a new run, linked to its source run. A retry of a partial or canceled run reuses the completed steps of the source run in place, and runs only the steps that did not complete.

## Requirements

### Requirement: `cortex_runs` records the failed run that a retry run replaces

A versioned migration MUST add a nullable `retried_from_run_id TEXT REFERENCES cortex_runs(run_id) ON DELETE SET NULL` column and a partial index on `retried_from_run_id` where it is not null to `cortex_runs`. `CortexRunRow` MUST expose `retriedFromRunId: string | null`, and all `src/state/runs.ts` reads and inserts MUST include it.

#### Scenario: A retried run persists its link to the failed run

- **GIVEN** a failed run `r-failed` in `cortex_runs`
- **WHEN** a retry run `r-retry` is inserted with `retriedFromRunId: "r-failed"`
- **THEN** `queryRun(pool, "r-retry")` returns `retriedFromRunId === "r-failed"`
- **AND** non-retry runs return `retriedFromRunId === null`

### Requirement: `CoreRuntime.retryRun` validates failed-run preconditions before launching

`retryRun(deps, input)` (bound as `CoreRuntime.retryRun` and exported from the package root) MUST validate the scope (`scope_refused`), require the target run to exist in `analysisId` (`run_not_found`), have `status` in `failed`, `partial`, or `canceled` (else `run_not_failed`), and have a non-null `planId` (`run_has_no_plan`), without throwing or calling a model.

#### Scenario: Retrying a non-failed run is refused

- **GIVEN** a run `r-1` with status `completed` (or `running`)
- **WHEN** a person calls `retryRun` on `r-1`
- **THEN** the result is `err({ type: "run_not_failed", runId: "r-1", status })`
- **AND** no new run row is inserted and no authorization occurs

#### Scenario: Retrying a run from another analysis is refused as not found

- **GIVEN** a failed run `r-1` belonging to analysis `a2`
- **WHEN** a person calls `retryRun` under analysis `a1`
- **THEN** the result is `err({ type: "run_not_found", runId: "r-1" })`

### Requirement: `CoreRuntime.retryRun` launches a linked run under caller authorization without duplicating UI prose

`retryRun` MUST enforce thread ownership (`thread_not_found` or `not_thread_owner` when `input.threadId` is given; when omitted, reuse `run.threadId` only if live in `analysisId` and owned by the caller, else no thread). It MUST launch the same `planId` through the plan launch path with `retriedFromRunId: input.runId`, caller `identity`/`auth`, and provenance `run-retry`, returning `plan_already_running` if an active run exists, and appending no synthetic chat prose.

#### Scenario: Retrying a failed run starts a new linked run under caller authorization

- **GIVEN** a failed run `r-1` of plan `pln-0000000a` in analysis `a1`
- **WHEN** a person calls `retryRun` with `{ attemptId, analysisId: "a1", projectId: "p1", runId: "r-1", threadId: "t1", identity, auth }`
- **THEN** `RunAuthorizer.authorize` is called with the caller's `auth` and scope
- **AND** a new run `r-2` starts with the same plan `pln-0000000a` and `retriedFromRunId === "r-1"`
- **AND** the result is `ok({ runId: "r-2", retriedFromRunId: "r-1", planId: "pln-0000000a" })`
- **AND** no synthetic chat message is appended to `t1`

#### Scenario: A person archives the thread during the authorization of a retry

- **GIVEN** a retry whose thread is live at the start of the request
- **WHEN** a person archives the thread before the run commits
- **THEN** a retry that named the thread gives `thread_not_found` and starts nothing, and a retry that named no thread starts with `threadId: null`

#### Scenario: Retrying a run without explicit threadId never subscribes another user's private thread

- **GIVEN** a failed run `r-1` originally launched from user `u-1`'s thread `t-1`
- **WHEN** user `u-2` calls `retryRun` on `r-1` without specifying `threadId`
- **THEN** a new run starts linked to `r-1` with `threadId: null`
- **AND** `t-1` receives no subscription

#### Scenario: Authorization refusal leaves no run

- **GIVEN** a `RunAuthorizer` that refuses authorization
- **WHEN** a person calls `retryRun` on a failed run `r-1`
- **THEN** `retryRun` returns `not_authorized` (or `suspended`)
- **AND** no run row and no workflow exist, and the plan is free

#### Scenario: Existing active run returns plan_already_running refusal

- **GIVEN** a failed run `r-1` of plan `pln-0000000a` and an already-running run `r-active` of `pln-0000000a`
- **WHEN** a person calls `retryRun` on `r-1`
- **THEN** the result is `err({ type: "plan_already_running", planId: "pln-0000000a", activeRunId: "r-active" })`
- **AND** no third run row is inserted

### Requirement: `cortex_step_executions` records the run that ran a reused step

A versioned migration MUST add a nullable `reused_from_run_id TEXT REFERENCES cortex_runs(run_id) ON DELETE SET NULL` column to `cortex_step_executions`. `StepExecutionRow` MUST expose `reusedFromRunId: string | null`, and `queryStepsByRun` MUST read it.

#### Scenario: A reused step row names its source run

- **GIVEN** a retry run `r-2` that reuses step `s1` of run `r-1`
- **WHEN** `queryStepsByRun(pool, "r-2")` runs
- **THEN** the row of `s1` has `status === "completed"` and `reusedFromRunId === "r-1"`
- **AND** each step that ran in `r-2` has `reusedFromRunId === null`

### Requirement: A retry of a partial or canceled run reuses its completed steps

When the source run has status `partial` or `canceled`, `retryRun` MUST map each plan step whose source row has `status = 'completed'` to `reusedFromRunId ?? sourceRunId`, and launch the new run with that map as `ExecuteAnalysisInput.reusedStepRunById`. A `failed` source MUST give an empty map. The workflow MUST seed its completed set with the keys of the map, and dispatch only the other steps.

#### Scenario: A partial run continues from its failed step

- **GIVEN** a `partial` run `r-1` of a plan `s1 -> s2` where `s1` completed and `s2` failed
- **WHEN** a person calls `retryRun` on `r-1`
- **THEN** the new run `r-2` has `reusedStepRunById === { s1: "r-1" }`
- **AND** `r-2` dispatches only `s2`
- **AND** each DAG snapshot of `r-2` shows `s1` as `completed`
- **AND** the seed of `s2` names the summary at `/{analysisId}/runs/r-1/s1/...`

#### Scenario: A blocked or canceled step runs again

- **GIVEN** a `canceled` run `r-1` where `s1` completed, `s2` was `blocked`, and `s3` was `canceled`
- **WHEN** a person calls `retryRun` on `r-1`
- **THEN** only `s1` is in `reusedStepRunById`
- **AND** `s2` and `s3` run in `runs/r-2/`

#### Scenario: A chained retry points at the run that ran the step

- **GIVEN** a run `r-2` that reused `s1` from `r-1` and ended `partial` with `s2` completed and `s3` failed
- **WHEN** a person calls `retryRun` on `r-2`
- **THEN** the new run has `reusedStepRunById === { s1: "r-1", s2: "r-2" }`
- **AND** the ledger row of `s1` in the new run has `reusedFromRunId === "r-1"`

#### Scenario: A failed run runs the whole plan again

- **GIVEN** a `failed` run `r-1` where `s1` completed
- **WHEN** a person calls `retryRun` on `r-1`
- **THEN** the new run has an empty `reusedStepRunById` and runs each step

### Requirement: The attempt id of a retry is the id of its run

A direct retry MUST require an `attemptId` UUID. The run of the retry MUST have that id, in lower case, as its `run_id` and thus as its workflow id. A replay of the attempt MUST give that run, also after the run ended, and it MUST NOT authorize, start, or write anything. An attempt that started nothing MUST leave nothing, thus a replay of it is a new launch.

#### Scenario: An accepted response is lost

- **GIVEN** a retry that started a run, and the caller lost the response
- **WHEN** the caller repeats the request after that run ended
- **THEN** the result gives the original `runId`, `retriedFromRunId`, and `planId`
- **AND** the attempt has one run, one workflow, and one authorization that stays

#### Scenario: Concurrent requests of one attempt

- **WHEN** two requests of the same attempt overlap
- **THEN** the two requests give the same run, and one workflow exists
- **AND** the authorization of the request that committed nothing is revoked

#### Scenario: A replay follows an authorization refusal

- **GIVEN** a retry whose authorization was refused
- **WHEN** the caller repeats the request with the same attempt id
- **THEN** the harness authorizes the request again, and starts the run or gives the new refusal

#### Scenario: A person starts a new retry

- **GIVEN** the run of a retry attempt that ended
- **WHEN** a caller uses a new attempt id for an eligible source run
- **THEN** the launch rules apply, and a new run can start

### Requirement: A replay of an attempt matches its run

The harness MUST compare the analysis, the person, and the source run of the request with the run that has the attempt id. When the request names a thread and the run has one, the two MUST be equal. A mismatch MUST give `retry_attempt_conflict` with no information about the run. The host MUST check the execute access before each retry request.

#### Scenario: An attempt id is replayed with different inputs

- **GIVEN** a retry that started a run
- **WHEN** a request repeats the id with a different analysis, person, source run, or thread
- **THEN** it gets `retry_attempt_conflict`, and it starts no work

#### Scenario: A replay moves no analysis

- **GIVEN** a retry that started a run, and an analysis that later moved to another project
- **WHEN** the caller repeats the request with the earlier project
- **THEN** it gets the run, and the analysis stays in its project

### Requirement: Each reader takes a reused step from the run that ran it

Each reader of a summary, an artifact, or the methods of a step MUST resolve the run of the step as the own value `reusedStepRunById[stepId]`, else `runId`: the seed of a downstream step, the steps-ended item of the run agent, and the synthesis inputs. `readRunMethods` and `inspect_run` MUST read the reuse from `cortex_step_executions.reused_from_run_id`. A reused step MUST emit no `step_completed` provenance event in the new run.

#### Scenario: The synthesis checks accept a reused summary

- **GIVEN** a retry run `r-2` that reuses `s1` from `r-1`
- **WHEN** the run agent submits a synthesis that cites `s1`
- **THEN** the synthesis inputs hold the summary of `s1` from `runs/r-1/s1/`
- **AND** the known files hold the files of `(r-1, s1)` and of `r-2`, and no other file of `r-1`

#### Scenario: The run agent gets the path of each reused summary

- **GIVEN** a retry run `r-2` that reuses `s1` from `r-1`
- **WHEN** the steps of `r-2` end
- **THEN** the steps-ended item of the run agent names `s1` with the path of its summary in `runs/r-1/s1/`

#### Scenario: A fresh step wrote no file

- **GIVEN** a retry run whose reused step wrote files and whose fresh steps wrote none
- **WHEN** the run agent submits a synthesis that cites a file of neither one
- **THEN** the check refuses the cited file, because the known files hold those of the reused step

#### Scenario: A reused step needs no executor

- **GIVEN** a partial run whose completed step names an agent that is no longer an executor
- **WHEN** a person calls `retryRun`
- **THEN** the launch resolves the executors, the templates, and the packages of the unfinished steps only, and the retry starts

### Requirement: A summary is read where the host keeps it

Each reader of the summary of a step MUST read it through the port of the host, because the folder of a step can leave the disk after its run. A read that fails MUST fail the durable step of the reader, which runs again.

#### Scenario: A retry whose reused step left the disk

- **GIVEN** a retry run that reuses `s1` from `r-1`, and the folder of `s1` only in the storage of the host
- **WHEN** a step that depends on `s1` starts
- **THEN** its seed holds the summary of `s1`

#### Scenario: A storage that does not answer at first

- **GIVEN** a host whose first read of a summary fails, and whose second read answers
- **WHEN** a step that depends on that summary starts
- **THEN** its seed holds the summary

### Requirement: A completed step with no summary is named

A completed step whose summary is in no place MUST be an error in the log, with the run and the step. The seed of each step that depends on it MUST name it, MUST say that its summary is missing, and MUST give its work folder and its files. The steps-ended item of the run agent MUST name each such step.

#### Scenario: The seed names the dependency

- **GIVEN** a completed step `s1` with the file `de.csv` and no summary in any place
- **WHEN** a step that depends on `s1` starts
- **THEN** its seed names `s1`, says that its summary is missing, and gives the path of `de.csv`
- **AND** the log holds an error with the id of `s1`

#### Scenario: The run agent gets the missing summary

- **GIVEN** a run whose completed steps are `s1` with a summary and `s2` with none
- **WHEN** the steps end
- **THEN** the steps-ended item says that `s2` completed with no summary

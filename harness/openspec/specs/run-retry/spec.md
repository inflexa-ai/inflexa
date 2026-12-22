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

### Requirement: A retry attempt has one run

A direct retry MUST require an `attemptId` UUID. At the launch boundary, the Harness MUST durably bind it to one run. A matching replay MUST recover that run after launch, including after the run ends. Dispatch recovery MUST use the same reservation and MUST NOT start another workflow for the attempt.

#### Scenario: An accepted response is lost

- **GIVEN** a retry attempt launched a run and the caller lost the response
- **WHEN** the caller repeats the request after that run reaches a terminal state
- **THEN** the result gives the original `runId`, `retriedFromRunId`, and `planId`
- **AND** the attempt produces one run and one billable launch

#### Scenario: Concurrent requests use the same reservation

- **WHEN** requests for the same attempt overlap
- **THEN** the requests use one run reservation
- **AND** a request while the first dispatch is in progress returns `retry_attempt_pending`
- **AND** a matching replay after acceptance returns that run

#### Scenario: Dispatch is interrupted after reservation

- **GIVEN** a retry attempt reserved a run and its host stopped before the workflow started
- **WHEN** the caller repeats the request inside the repair grace
- **THEN** it gets `retry_attempt_pending`
- **WHEN** the caller repeats the request after the repair grace
- **THEN** the repeated request starts the workflow of the reserved run
- **AND** if the workflow had already started before the host stopped, each replay returns that run without another launch

#### Scenario: A replay follows an authorization refusal

- **GIVEN** the authorization of a reserved attempt was refused, and its run failed
- **WHEN** the caller repeats the request
- **THEN** the Harness authorizes the current request again and starts the reserved run, or gives the new refusal
- **AND** the attempt still has one run

#### Scenario: The start of a retry is ambiguous

- **GIVEN** the launcher of a reserved attempt failed, and the workflow can exist
- **THEN** the request gets `retry_attempt_pending`, and the run and its mandate stay
- **WHEN** the caller repeats the request after the repair grace and no workflow exists
- **THEN** the repeated request starts the workflow of the reserved run

#### Scenario: A late dispatcher cannot fail a reopened run

- **GIVEN** a replay reopened a reserved run after the repair grace
- **WHEN** the first dispatcher of the attempt gets an authorization refusal later
- **THEN** the run stays `running`

#### Scenario: A replay follows the archive of a thread

- **GIVEN** a retry attempt reserved a run for a thread, and the thread is archived
- **WHEN** the caller repeats the request
- **THEN** a started run is returned, and a reserved run starts with its saved thread

#### Scenario: A saved thread ID names a thread of another user

- **GIVEN** a reserved run saved a thread, and the thread ID now names a thread of another user or analysis
- **WHEN** a replay reopens the run
- **THEN** the run starts with no thread, and the thread gets no subscription

#### Scenario: A replay writes nothing

- **GIVEN** the run of a retry attempt started
- **WHEN** the caller repeats the request
- **THEN** the replay returns the run, and it moves no file index

#### Scenario: A person intentionally starts a new retry

- **GIVEN** the accepted run of a retry attempt ended
- **WHEN** a caller uses a new attempt ID to retry an eligible source run
- **THEN** the existing launch rules apply and can start a new run

### Requirement: An attempt binds to the original caller scope and request

The Harness MUST compare the caller's user, organization, analysis, project, source run, and optional requested thread with the saved attempt before it uses the reservation. A mismatch MUST return `retry_attempt_conflict` with no run information. The host MUST check current execute access before each retry request.

#### Scenario: An attempt ID is replayed with different inputs

- **GIVEN** a retry request reserved a run
- **WHEN** a request repeats the ID with a different caller scope or changes the requested thread
- **THEN** it gets a conflict
- **AND** it gets no private run result and starts no work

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

### Requirement: The run reads a reused step from the run that ran it

Each reader of a summary, an artifact, or the methods of a step MUST resolve the run of the step as the own value `reusedStepRunById[stepId]`, else `runId`: the seed of a downstream step, the steps-ended item of the run agent, and the synthesis inputs. `readRunMethods` and `inspect_run` MUST read the reuse from `cortex_step_executions.reused_from_run_id`. A reused step MUST emit no `step_completed` provenance event in the new run.

#### Scenario: The synthesis checks accept a reused summary

- **GIVEN** a retry run `r-2` that reuses `s1` from `r-1`
- **WHEN** the run agent submits a synthesis that cites `s1`
- **THEN** the synthesis inputs hold the summary of `s1` from `runs/r-1/s1/`
- **AND** the known files hold the indexed files of `(r-1, s1)` and of `r-2`, and no other file of `r-1`

#### Scenario: The run agent gets the path of each reused summary

- **GIVEN** a retry run `r-2` that reuses `s1` from `r-1`
- **WHEN** the steps of `r-2` end
- **THEN** the steps-ended item of the run agent names `s1` with the path of its summary in `runs/r-1/s1/`

#### Scenario: The known files stay open when the fresh steps indexed nothing

- **GIVEN** a retry run whose reused step indexed files and whose fresh steps indexed none
- **WHEN** the run agent submits a synthesis
- **THEN** the check of the cited files is off, as for a run that indexed no file

#### Scenario: A reused step needs no executor

- **GIVEN** a partial run whose completed step names an agent that is no longer an executor
- **WHEN** a person calls `retryRun`
- **THEN** the launch resolves the executors, the templates, and the packages of the unfinished steps only, and the retry starts

### Requirement: Each dispatch of a plan run holds a token
Each reservation of a plan run MUST write a new dispatch token on the run row: a new run, a rerun of the same launch call, an ad hoc redelivery, and a reopen of a retry. The authorization of the dispatch MUST carry that token. The mandate reference of a run MUST change only under the current token, and the write MUST tell the caller whether it changed the row.

#### Scenario: A late dispatcher with a stale token cannot write the mandate reference
- **GIVEN** a run whose first dispatcher holds token A, and a reopen that wrote token B
- **WHEN** the first dispatcher writes its mandate reference with token A
- **THEN** the write changes nothing, and it tells the caller so
- **AND** a write with token B changes the reference

### Requirement: A failed start frees the plan slot
When the workflow start of a dispatch fails and DBOS holds no workflow of the run, the dispatch MUST fail the run at once while it holds the current token, and revoke its mandate. Then a new attempt for the same plan MUST get a new run with no restart of the host. When DBOS holds the workflow, the run MUST stay as it is.

#### Scenario: A new attempt after a failed start gets a new run
- **GIVEN** a retry whose launcher throws before DBOS writes the workflow
- **WHEN** a person retries the same plan with a new attempt id
- **THEN** the new attempt starts a new run, and no restart and no boot repair runs between the two

#### Scenario: A start that DBOS holds keeps its run
- **GIVEN** a retry whose launcher throws after DBOS wrote the workflow
- **THEN** the run stays `running`, and a replay of the attempt gives `retry_attempt_pending` or the run

### Requirement: The workflow of a run works only under the current token
The workflow input of a plan run MUST carry the token of its dispatch. Before any work, the workflow MUST claim the run row in one statement under that token. When the run is no longer `running`, the workflow MUST end with no work, keep the row, and revoke its own mandate. When the run is `running` under a different token, or when the claim fails each attempt, the workflow MUST fail the run with no work and revoke its own mandate.

#### Scenario: A late start of a failed dispatch does no work
- **GIVEN** a dispatch that failed its run after a launcher throw
- **WHEN** DBOS starts the workflow of that dispatch later
- **THEN** the workflow opens no charge and writes no step row, and the run keeps its failure

#### Scenario: A start of a replaced dispatch ends the run
- **GIVEN** a run whose row holds token B, and a workflow whose input holds token A
- **WHEN** the workflow starts
- **THEN** the workflow opens no charge and writes no step row, the run is `failed`, and the mandate of each dispatch is revoked

### Requirement: A claimed run takes no dispatch write
After the claim, a renewal, a reopen, and a fail of a dispatch MUST refuse the run under the row lock. The boot repair MUST refuse it too, except when its workflow ended before the workflow recorded its own claim.

#### Scenario: A dispatch write in flight decides the claim
- **GIVEN** a renewal, a fail, or a reopen of the run that holds the row lock and did not commit
- **WHEN** the workflow claims the run
- **THEN** the claim waits for the commit, and the workflow does no work

#### Scenario: A claimed run takes no dispatch write
- **GIVEN** a run that its workflow claimed
- **WHEN** a renewal, a fail, a reopen, or the boot repair meets the run
- **THEN** each one leaves the run as it is

### Requirement: A new dispatch revokes the mandate that it replaces
A renewal and a reopen MUST give the mandate reference of the earlier dispatch to the new dispatch, and the row MUST keep it until the new dispatch writes its own. The new dispatch MUST revoke it with its own credential after its reservation commits, and it MUST authorize and start only after that revoke succeeds. When the revoke fails, the dispatch MUST fail the run and keep the reference. A revoke of a mandate that is stopped already MUST succeed. The credential that a revoke by mandate id carries can be revoked already, thus a host MUST then stop the mandate under its own identity.

#### Scenario: A stalled dispatch loses its mandate
- **GIVEN** a dispatch that wrote its mandate and stalled before its start
- **WHEN** a replay of the attempt reopens the run
- **THEN** the replay revokes the mandate of the stalled dispatch, and the row names the mandate of the replay

#### Scenario: The revoke of a replaced mandate fails
- **GIVEN** a run row that names the mandate of an earlier dispatch
- **WHEN** the host cannot revoke that mandate for a new dispatch
- **THEN** the new dispatch authorizes nothing, the run is `failed`, and the row still names the mandate of the earlier dispatch

### Requirement: The boot repair ends a run whose workflow did no work
The boot repair MUST fail a `running` run that holds a dispatch token, when its workflow ended before the workflow recorded its own claim of the run. A claim that the boot set for the workflow, and a launch intent that stays, MUST NOT keep such a run. A run whose workflow recorded its claim MUST stay.

#### Scenario: A workflow that ended before its claim
- **GIVEN** an unclaimed `running` run with a token, whose workflow ended with an error
- **WHEN** the host boots
- **THEN** the run is `failed`, and its plan slot is free

#### Scenario: A workflow of a boot start that ended before its claim
- **GIVEN** a `running` run that the boot claimed from its launch intent, whose workflow ended with an error before it recorded its claim
- **WHEN** the repair runs
- **THEN** the run is `failed`, and its plan slot is free

#### Scenario: A workflow that ended after its claim
- **GIVEN** a `running` run whose workflow recorded its claim and then ended
- **WHEN** the repair runs
- **THEN** the run stays `running`

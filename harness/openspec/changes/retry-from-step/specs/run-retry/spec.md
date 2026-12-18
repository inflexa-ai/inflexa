## MODIFIED Requirements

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

## ADDED Requirements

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

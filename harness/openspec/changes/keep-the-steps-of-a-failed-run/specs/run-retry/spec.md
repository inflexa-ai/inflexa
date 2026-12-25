## REMOVED Requirements

### Requirement: A retry of a partial or canceled run reuses its completed steps

**Reason**: A `failed` source gave an empty map, thus a retry ran each finished step again. The status of a run says nothing about its completed steps, whose outputs are registered.
**Migration**: The requirement "A retry reuses the completed steps of its source run" holds for each source status. A host changes nothing.

## ADDED Requirements

### Requirement: A retry reuses the completed steps of its source run

For each source run that a retry accepts (`failed`, `partial`, `canceled`, or paused), `retryRun` MUST map each plan step whose source row is `completed` to `reusedFromRunId ?? sourceRunId`, and launch the new run with that map as `ExecuteAnalysisInput.reusedStepRunById`. The workflow MUST seed its completed set with the keys of the map, and dispatch only the other steps. The map MUST NOT depend on the status of the source run, because a step completes only after its outputs are registered.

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

#### Scenario: The run agent failed before the end of the steps

- **GIVEN** a run `r-1` where `s1` completed, and whose run agent failed while `s2` ran, thus `r-1` is `failed`
- **WHEN** a person calls `retryRun` on `r-1`
- **THEN** the new run has `reusedStepRunById === { s1: "r-1" }` and dispatches only `s2`

#### Scenario: A launch ended a dead run

- **GIVEN** a run `r-1` where `s1` completed, and which a launch ended as `failed` because its workflow was dead
- **WHEN** a person calls `retryRun` on `r-1`
- **THEN** the new run has `reusedStepRunById === { s1: "r-1" }` and dispatches only `s2`

#### Scenario: A failed run whose steps all completed

- **GIVEN** a `failed` run `r-1` whose plan steps all completed and which has no synthesis
- **WHEN** a person calls `retryRun` on `r-1`
- **THEN** the new run dispatches no step, and its run agent writes the synthesis from the summaries of `r-1`

#### Scenario: A failed run completed no step

- **GIVEN** a `failed` run `r-1` with no completed step
- **WHEN** a person calls `retryRun` on `r-1`
- **THEN** the new run has an empty `reusedStepRunById` and runs each step

### Requirement: A host reads how many steps a retry keeps

`countStepsKeptByRetry(pool, analysisId, runIds)` MUST give, in one statement, the count of the plan steps that a retry of each run reuses. The count MUST be the size of the `reusedStepRunById` that a retry at that time gives, thus it leaves out the `synthesis` row. A run that a retry refuses because of its status or because it has no plan MUST have no entry. A run of another analysis MUST have no entry. An empty list MUST send no statement.

#### Scenario: The count agrees with the retry

- **GIVEN** a `failed` run with the completed steps `s1` and `synthesis` and the failed step `s2`
- **WHEN** a host reads the count, and a person then retries the run
- **THEN** the count is 1, and the new run has one entry in `reusedStepRunById`

#### Scenario: A retry that keeps nothing

- **GIVEN** a `failed` run with no completed step
- **WHEN** a host reads the count
- **THEN** the entry of the run is 0

#### Scenario: A run with no retry

- **GIVEN** a `completed` run, a `running` run that is not paused, and a `failed` run with no plan
- **WHEN** a host reads the counts
- **THEN** no one of them has an entry

#### Scenario: A paused run

- **GIVEN** a paused run where `s1` completed
- **WHEN** a host reads the count
- **THEN** the entry of the run is 1

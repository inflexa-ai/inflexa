## MODIFIED Requirements

### Requirement: `CoreRuntime.retryRun` validates failed-run preconditions before launching

`retryRun(deps, input)` (bound as `CoreRuntime.retryRun` and exported from the package root) MUST validate the scope (`scope_refused`), require the target run to exist in `analysisId` (`run_not_found`), have `status` in `failed`, `partial`, or `canceled`, or be a paused run (else `run_not_failed`), and have a non-null `planId` (`run_has_no_plan`), without throwing or calling a model. A run is paused when its status is `running`, and a live workflow of the run waits in the state `paused` with no resume. Its run credential is then suspended. A run that waits only in `retrying` is not paused, because time ends the wait.

#### Scenario: Retrying a non-failed run is refused

- **GIVEN** a run `r-1` with status `completed`, or with status `running` and no wait in `paused`
- **WHEN** a person calls `retryRun` on `r-1`
- **THEN** the result is `err({ type: "run_not_failed", runId: "r-1", status })`
- **AND** no new run row is inserted and no authorization occurs

#### Scenario: Retrying a run from another analysis is refused as not found

- **GIVEN** a failed run `r-1` belonging to analysis `a2`
- **WHEN** a person calls `retryRun` under analysis `a1`
- **THEN** the result is `err({ type: "run_not_found", runId: "r-1" })`

### Requirement: A retry of a partial or canceled run reuses its completed steps

When the source run has status `partial` or `canceled`, or is paused, `retryRun` MUST map each plan step whose source row has `status = 'completed'` to `reusedFromRunId ?? sourceRunId`, and launch the new run with that map as `ExecuteAnalysisInput.reusedStepRunById`. A `failed` source MUST give an empty map. The workflow MUST seed its completed set with the keys of the map, and dispatch only the other steps.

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

## ADDED Requirements

### Requirement: A retry of a paused run ends it in the transaction of the launch

A retry MUST let each person whom the host admits continue a paused run as a new run, under the identity and the credential of that person. It MUST do these acts in this order:

1. The checks, the snapshot, the packages, and the authorization of the new run. A refusal MUST leave the source run paused.
2. In the one transaction of the launch: lock the row of the source run, make sure that the run is still paused, set its status to `canceled` with the reason of a cancel, read its completed steps, insert the new run, and enqueue its workflow. A failure MUST roll back each of these writes, thus the source run stays paused.

The completed steps of the new run MUST be the ones that the transaction read.

#### Scenario: A second person continues a paused run

- **GIVEN** a run `r-1` of `u1` where `s1` completed and `s2` waits in `paused`
- **WHEN** `u2` calls `retryRun` on `r-1`
- **THEN** a new run of `u2` starts with `reusedStepRunById === { s1: "r-1" }`, and runs only `s2`
- **AND** `r-1` is `canceled`, and the authorization of the new run is the one of `u2`

#### Scenario: The host refuses the second person

- **GIVEN** a paused run `r-1` of `u1`, and a host that refuses to authorize `u2`
- **WHEN** `u2` calls `retryRun` on `r-1`
- **THEN** the retry gives the refusal, and `r-1` stays paused
- **AND** a resume by `u1` continues `r-1`

#### Scenario: The launch of the new run fails

- **GIVEN** a paused run `r-1`, and a launch whose transaction fails after the end of `r-1`
- **WHEN** a person calls `retryRun` on `r-1`
- **THEN** `r-1` is `running` and paused, and no new run exists

#### Scenario: A step ends during the authorization

- **GIVEN** a paused run whose step `s3` still runs
- **WHEN** `s3` completes after the start of the retry and before its transaction
- **THEN** the new run reuses `s3`

### Requirement: A retry that comes after a resume starts nothing

When the source run is no longer paused at its lock, the retry MUST start nothing, MUST revoke its new authorization, and MUST give `plan_already_running` with the id of the source run. When the source run ended in that time, it MUST give `run_not_failed` with its status instead.

#### Scenario: A resume comes first

- **GIVEN** a paused run `r-1` of `u1`
- **WHEN** `u1` resumes `r-1` while the host authorizes the retry of `u2`
- **THEN** the retry gives `plan_already_running` with the id `r-1`, its authorization is revoked, and `r-1` continues

#### Scenario: The source run ends during the authorization

- **GIVEN** a paused run `r-1` of `u1`
- **WHEN** `u1` stops `r-1` while the host authorizes the retry of `u2`
- **THEN** the retry gives `run_not_failed` with the status `canceled`, and it starts nothing

### Requirement: The new run starts after the end of the paused run

The input of the new run MUST name the paused run that it ended, as `endsRunId`. The body MUST wait for the workflow that ends the work of that run before it opens its charge and before it starts a step (see the `run-cancellation` capability). Thus the two runs never work at the same time. The end commits with the new run, thus a crash after the commit leaves no workflow, no machine, no charge, and no authorization of the earlier run. A failed end MUST go to the log, and the new run MUST go on.

#### Scenario: A crash directly after the commit

- **GIVEN** a retry that committed, and a host that stops before the body of the new run starts
- **WHEN** a host starts again
- **THEN** the workflows of the earlier run are canceled, its authorization is revoked, and the new run works to its end

#### Scenario: The threads of the earlier run get its end

- **GIVEN** a paused run of `u1` whose thread subscribes to it
- **WHEN** `u2` retries the run
- **THEN** the inbox of that thread gets one `run.failed` item, the same as for a stop

### Requirement: A run names the run that continues it

`CortexRunRow` MUST expose `retriedBy: { runId: string, userId: string | null } | null`: the newest run whose `retried_from_run_id` is the run, with its person. Each read of the state module that gives a `CortexRunRow` MUST fill it in the same statement. It holds for each retry, and not only for the retry of a paused run.

#### Scenario: The earlier run links to the new one

- **GIVEN** a paused run `r-1` of `u1`, and a retry `r-2` of `u2`
- **WHEN** a host reads `r-1`
- **THEN** its `retriedBy` is `{ runId: "r-2", userId: "u2" }`

#### Scenario: A run with no retry

- **WHEN** a host reads a run that nobody retried
- **THEN** its `retriedBy` is `null`

## MODIFIED Requirements

### Requirement: collectAndComplete records the run synthesis outcome

`collectAndComplete` SHALL persist the run's synthesis outcome onto the run row
via `setRunSynthesisOutcome` as part of the terminal finalisation, whenever run-
level synthesis ran (`synthesisEnabled` and at least one step completed), or the
run agent failed while synthesis is enabled. The parent workflow body SHALL thread the classified outcome of the run agent — one of
`produced`, `skipped_no_summaries`, `skipped_blocker`, or `failed`, with an
optional reason string — into `collectAndComplete`. The run status and the
synthesis outcome are recorded independently: a `failed` or `skipped_*` outcome
can accompany a `completed` or `partial` run status, and the run status reflects
the compute steps (see "A synthesis failure keeps the compute-derived status").

The write SHALL be its own concern within finalisation (log-don't-rollback like
the other terminal writes): a `setRunSynthesisOutcome` failure SHALL be logged
without rolling back the run-status write or the other finalisation steps. When
synthesis did not run for the run (disabled, or no step completed), the synthesis
columns SHALL be left NULL (unknown).

#### Scenario: A produced synthesis is recorded on a completed run

- **WHEN** `synthesizeFindings` returns a `produced` outcome and the run finalises `completed`
- **THEN** `collectAndComplete` persists `synthesis_status = "produced"` and `synthesis_reason = NULL` on the run row

#### Scenario: A blocker skip is recorded on a completed run

- **WHEN** `synthesizeFindings` returns a `skipped_blocker` outcome with a reason and the run finalises `completed`
- **THEN** `collectAndComplete` persists `synthesis_status = "skipped_blocker"` and `synthesis_reason` = the blocker reason, while `status` stays `"completed"`

#### Scenario: A synthesis failure is recorded alongside the failed status

- **WHEN** the run agent fails before the end of the steps (forcing `status = "failed"`)
- **THEN** `collectAndComplete` persists `synthesis_status = "failed"` with the failure reason AND sets `status = "failed"`, and the body re-throws so the workflow record is `ERROR`

#### Scenario: A synthesis failure is recorded beside the compute-derived status

- **GIVEN** each step completed
- **WHEN** the synthesis turn of the run agent fails
- **THEN** `collectAndComplete` persists `synthesis_status = "failed"` with the failure reason AND sets `status = "completed"`, and the workflow record is `SUCCESS`

#### Scenario: Synthesis that never ran leaves the columns unknown

- **WHEN** synthesis is skipped entirely because no step completed (or synthesis is disabled)
- **THEN** the run's `synthesis_status` and `synthesis_reason` remain NULL

#### Scenario: A suspended synthesis leaves the columns unknown

- **WHEN** a model request of the synthesis fails with a `suspend` error, and the synthesis waits in `paused`
- **THEN** the run's `synthesis_status` and `synthesis_reason` remain NULL during the pause

### Requirement: collectAndComplete derives the terminal status of the run

`collectAndComplete` MUST set `cortex_runs.status` through `deriveFinalStatus`,
unless an override applies. The run-agent-failure requirement and the charge-open
requirement give the overrides. `deriveFinalStatus` MUST return one of
`"completed"`, `"partial"`, `"failed"`, or `"canceled"`. It MUST apply these
rules in this order:

- If a step failed, the status is `"partial"` when at least one step completed. Otherwise, the status is `"failed"`.
- If the run has a canceled step, the status is `"canceled"`.
- If all steps completed, the status is `"completed"`. If fewer steps completed than the plan holds, the status is `"partial"`.

The status write SHALL run inside a `DBOS.runStep` named `persist-final-status`.
The step MUST retry a failed write with backoff. It MUST make at most 5
attempts. The first wait is 1 second, and each next wait is two times the wait
before it. A cancel of the workflow MUST stop the retries. A refused write MUST
NOT retry.

The last failed attempt MUST NOT fail the step. The step SHALL log the failure
with the `runId` and status, without masking the workflow error, and it MUST
give a failed result. A replay MUST give the same result. The body MUST then
take the failed-write path of "The body owns the end of the run unless the
canceler wins the row".

An attempt can emit `run_completed` in its transaction, and then its commit can
fail. A later attempt of the same execution MUST NOT emit `run_completed` again.

The status write MUST remove each NUL character from the error text before it
writes the row. The database rejects a NUL in text, thus the write cannot fail
for its own values.

The status write MUST change the run row only when the row is still `running`.
The run canceler can write `canceled` after an engine cancel, while a
`persist-final-status` step that started before the cancel still runs. In that
case the row MUST keep `canceled`. Of these two terminal writes, the first wins.

The `persist-final-status` step records the run outcome metric. It also records
the outcome metric of each settled step whose child wrote no terminal row. The
step MUST record these metrics only when its write changed the row. Thus the
writer that wins the row records the outcome of the run one time. A refused
write MUST NOT fail the step, and the body MUST continue with its next terminal
step.

#### Scenario: Some steps fail after others completed

- **GIVEN** a run where step A completed and step B failed
- **WHEN** `collectAndComplete` runs
- **THEN** `deriveFinalStatus` returns `"partial"` and `cortex_runs.status = "partial"` with `completed_at` set
- **AND** a `data-run-completed` part is emitted carrying a note that results are partial

#### Scenario: All steps complete

- **WHEN** every step in the plan completed and synthesis succeeded
- **THEN** `cortex_runs.status = "completed"` and `completed_at` is set

#### Scenario: persist-final-status failure does not mask the workflow error

- **GIVEN** a run whose run agent failed before the end of the steps
- **WHEN** each attempt of the status write of `persist-final-status` fails
- **THEN** the error is logged with the `runId` and intended status
- **AND** the body still throws the error of the run agent, and the DBOS workflow record keeps it

#### Scenario: An error text with a NUL character is written without it

- **GIVEN** a failure reason that holds a NUL character
- **WHEN** the status write of `persist-final-status` writes the status `failed`
- **THEN** the write changes the row, and the error of the row is the failure reason with no NUL character

#### Scenario: A transient failure of the status write retries

- **GIVEN** a `running` run row
- **WHEN** the first attempt of the status write fails and the second attempt changes the row to `completed`
- **THEN** the row holds `completed`
- **AND** the step closes the charge with `{ kind: "ok" }` and revokes the run authorization one time
- **AND** no `close-running-charge` or `revoke-run-auth` step runs

#### Scenario: A failed commit after the emit does not emit again

- **GIVEN** an attempt of the status write that emits `run_completed` and whose commit then fails
- **WHEN** the next attempt changes the row
- **THEN** the run emit holds one `run_completed` event for the execution

#### Scenario: A cancel stops the retries

- **GIVEN** a status write whose first attempt failed before its emit
- **WHEN** an engine cancel of the parent lands before the next attempt
- **THEN** the next attempt does not run, and the body stops with the engine cancel
- **AND** the body closes no charge, revokes no authorization, and emits no `run_completed` event

#### Scenario: A late status write keeps the cancel of the canceler

- **GIVEN** a `persist-final-status` step that started before an engine cancel
- **AND** the run canceler then changed the run row to `canceled`
- **WHEN** the step writes the status `completed`
- **THEN** the run row keeps the status `canceled` and the error `external_cancel`
- **AND** the step records no run outcome metric and no step outcome metric

#### Scenario: A won status write records the outcome one time

- **WHEN** the `persist-final-status` step changes a `running` row to `partial`
- **THEN** the step records one run outcome metric with the status `partial`

## ADDED Requirements

### Requirement: A synthesis failure keeps the compute-derived status

A failure of the run agent after the end of the steps is a synthesis failure. It
MUST NOT change the run status: `collectAndComplete` MUST set the status that
`deriveFinalStatus` gives, close the charge with that status, and end with no
throw. A `"completed"` or `"partial"` run then MUST report to the subscribed
threads and carry a fixed note, with no text of the error, on `data-run-completed`.

A synthesis that pauses is not a synthesis failure (see `work-pause`).

#### Scenario: The synthesis fails after each step completed

- **GIVEN** each step completed
- **WHEN** the synthesis turn of the run agent fails
- **THEN** `cortex_runs.status = "completed"`, `synthesis_status = "failed"`, and `synthesis_reason` holds the failure reason
- **AND** the charge closes with `{ kind: "ok" }`, and the run authorization is revoked
- **AND** `data-run-completed` carries the fixed synthesis-failure note with no text of the error, and the workflow record is `SUCCESS`
- **AND** the launching thread holds the report of the run agent, and no `run.failed` item

#### Scenario: The synthesis fails after some steps failed

- **GIVEN** a step completed and a step failed
- **WHEN** the synthesis turn of the run agent fails
- **THEN** `cortex_runs.status = "partial"` and `synthesis_status = "failed"`
- **AND** a retry of the run is permitted, and it runs only the step that did not complete

#### Scenario: A compute failure keeps the retry of the whole plan

- **GIVEN** each step failed
- **WHEN** the run ends
- **THEN** `cortex_runs.status = "failed"`, and a retry of the run is permitted, and it runs each step

#### Scenario: A recovery of the end of the steps keeps its classification

- **GIVEN** the end-of-steps item committed with no early failure, and the synthesis then failed before the step was recorded
- **WHEN** the end of the steps runs again
- **THEN** the run keeps the classification of the item, and it ends `completed`

#### Scenario: A failed cleanup does not stop the outcome

- **GIVEN** a run agent that fails while a step asks
- **WHEN** the answer to the open ask cannot be written
- **THEN** the run still gets the outcome `failed`, and the turn ends with its own error

#### Scenario: The run agent marks its failure before it cancels a step

- **GIVEN** a run agent that fails while a step runs
- **WHEN** the run reads the end of its steps
- **THEN** the run sees the failure of the run agent, and the run ends `failed`

#### Scenario: A synthesis that pauses does not fail the run

- **GIVEN** each step completed, and a model request of the synthesis fails with a `suspend` error
- **WHEN** the user resumes the run
- **THEN** the synthesis sends the request again, and `collectAndComplete` runs after the synthesis ends
- **AND** the run row stays `running` during the pause

### Requirement: A run agent failure before the end of the steps fails the run

A failure of the run agent before the end of the steps cuts the compute. Then
`collectAndComplete` MUST set the status `"failed"` with the error
`run-agent-failed: <reason>`, close the charge `error`, put `run.failed` into the
subscribed threads, and the body MUST throw. The run agent MUST record its
failure before it cancels a step. A run that recorded
the end of its steps before this rule keeps the earlier rule: each failure of the run agent
sets `"failed"`.

#### Scenario: A run before this rule keeps the earlier rule

- **GIVEN** a run that recorded the end of its steps before this rule
- **WHEN** the synthesis turn of the run agent fails after each step completed
- **THEN** `cortex_runs.status = "failed"`, and the replay of the body gives the same operations

#### Scenario: The run agent fails before the end of the steps

- **GIVEN** a run with a step that runs
- **WHEN** a turn of the run agent fails before the end of the steps
- **THEN** `cortex_runs.status = "failed"` with the error `run-agent-failed: <reason>`, and `synthesis_status = "failed"`
- **AND** the charge closes with `{ kind: "error" }`, the launching thread holds one `run.failed` item, and the workflow record is `ERROR`

## REMOVED Requirements

### Requirement: A synthesis failure gives a failed terminal status

**Reason**: A synthesis failure no longer changes the run status. Only a run agent failure that cuts the compute forces `failed`.

**Migration**: Read `synthesis_status` for the state of the synthesis. See "A synthesis failure keeps the compute-derived status".

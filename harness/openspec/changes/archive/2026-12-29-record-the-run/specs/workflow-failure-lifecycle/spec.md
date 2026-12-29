## MODIFIED Requirements

### Requirement: The body owns the end of the run unless the canceler wins the row

The run body and the run canceler race at the end of a run, and the first terminal write of the run row wins. The writer that wins the row owns each act of the run end: the `run_completed` emit, the charge close, and the run-authorization revoke. When the status write of the body fails for good, no writer owns the row, and the body owns the run end. A failure that a later try can pass is no such failure: the step tries again (see "collectAndComplete derives the terminal status of the run"). In this requirement, a failed write is one that the step does not try again. The body MUST do these acts only as the owner of the row, or after its status write failed.

When the body revokes the run authorization, it MUST emit `run_completed` before the revoke. A host can persist the run end under the run credential, and the revoke ends that credential.

The transaction of the status write MUST also end the open steps of the run (see `endOpenSteps` in the `step-execution-tracking` capability), and it MUST keep the facts of the end for the provenance log (see the `provenance-recorder` capability). When one of the two fails, the status write fails. Thus a run that ended has no open step.

The body MUST NOT emit `run_completed` before its status write. When the write of `persist-final-status` changes the row, the same step MUST do these acts, in this order:

1. It emits `run_completed` with the status of the body. The emit MUST occur before another reader can see the terminal status of the row.
2. It records the outcome metrics.
3. It closes the running charge with the outcome of the status.
4. It revokes the run authorization.

These acts come before `persist-synthesis-outcome` and `sweep-pending-steps`.

The emit order lets a host that exits when its poll sees a terminal row flush the run end first. An engine cancel cannot stop a step that started, thus a cancel cannot cut the body between its won write and these acts.

When the status write is refused or fails, the body MUST close the charge in the `close-running-charge` step. Then the `revoke-run-auth` step MUST emit `run_completed`, and then it MUST revoke the authorization. The step MUST NOT emit when an attempt of the status step emitted it in this execution. The charge close comes first, because it is the step that stops the body when the canceler won the row. A refused write has two causes:

- The run canceler won the row. The canceler cancels the engine before its write, thus the `close-running-charge` step throws the engine cancel. The body then stops, and it does no act of the run end.
- A recovery runs the status step again after its own write landed and before the step was recorded. The body owns the row, thus it completes the run end.

After a failed write, an engine cancel can land after the charge close and before `revoke-run-auth`. The cancel then stops the body before the step emits. Thus the body emits no run end, and the canceler owns the rest of the run end.

When a recovery replays the body and gives the step that emitted from the cache, the body MUST emit `run_completed` again, outside the step. That step is the won `persist-final-status` step, or the `revoke-run-auth` step of a refused or failed write. The event MUST carry the same status, `atMs`, and `durationMs`. The body MUST NOT close the charge or revoke the authorization again.

After a failed write, the row stays `running`. Thus, after the emit and the revoke, the body MUST record its run end in the durability engine. The record is a workflow event that holds these values:

- the status and the error that the failed write tried to write
- the result of the charge close, and the result of the revoke.

The run canceler reads it, ends the row and the open steps with it, and keeps the facts of the end. It does no other act of the run end (see the `run-cancellation` capability). The body MUST NOT record a run end after a won or a refused write.

The record MUST come after the charge close, the emit, and the revoke. A cancel that lands before the record stops the body, thus the body records nothing, and the canceler owns the rest of the run end. A failure of the record other than the cancel MUST go to the log, and the body MUST continue with its next terminal step.

One race keeps two run ends. An attempt emits `run_completed`, its commit fails, and an engine cancel lands before the next attempt. The canceler then wins the row and records the second run end. The emit before the commit causes this race, and this requirement accepts it.

#### Scenario: A won status write emits one run end before the row shows it

- **WHEN** the status write of `persist-final-status` changes a `running` row to `completed`
- **THEN** the run emit receives one `run_completed` event with the status `completed`
- **AND** the emit occurs before another reader can see the status `completed` on the row
- **AND** the same step closes the charge with `{ kind: "ok" }` and revokes the run authorization with `workflow-completed`

#### Scenario: An engine cancel does not cut the acts of a won write

- **GIVEN** a `persist-final-status` step whose write changed the row to `completed`
- **WHEN** an engine cancel of the parent lands before the step ends
- **THEN** the step still closes the charge with `{ kind: "ok" }` and revokes the run authorization

#### Scenario: A write that the canceler refused leaves the run end to the canceler

- **GIVEN** the run canceler canceled the engine and changed the row to `canceled`
- **WHEN** the status write of the body changes nothing
- **THEN** the body emits no `run_completed` event
- **AND** the `close-running-charge` step throws the engine cancel, thus the body closes no charge and revokes no authorization

#### Scenario: A recovery after the own write landed completes the run end

- **GIVEN** a `persist-final-status` step whose write landed before a crash, and whose result DBOS did not record
- **WHEN** the recovery runs the step again and the write changes nothing
- **THEN** the body closes the charge in `close-running-charge`
- **AND** the `revoke-run-auth` step emits `run_completed` with the `atMs` of the terminal clock read of the first execution, and then it revokes the authorization

#### Scenario: A replay of a won step emits the run end again

- **WHEN** a recovery replays the body and DBOS gives the won `persist-final-status` step from the cache
- **THEN** the body emits `run_completed` again with the same status, `atMs`, and `durationMs`
- **AND** the body does not close the charge or revoke the authorization again

#### Scenario: A replay of the revoke step emits the run end again

- **GIVEN** a status write that was refused or that failed, and a `revoke-run-auth` step that completed
- **WHEN** a recovery replays the body and DBOS gives `close-running-charge` and `revoke-run-auth` from the cache
- **THEN** the body emits `run_completed` again with the same status, `atMs`, and `durationMs`
- **AND** the body does not close the charge or revoke the authorization again

#### Scenario: A failed status write still closes the charge

- **WHEN** the database refuses the status write of `persist-final-status` for good
- **THEN** the body logs the failure with the `runId` and the status
- **AND** the body closes the charge in `close-running-charge`
- **AND** the `revoke-run-auth` step emits `run_completed`, and then it revokes the authorization

#### Scenario: An attempt that emitted keeps one run end before the revoke

- **GIVEN** an attempt of the status write that emits `run_completed` and whose commit then fails
- **WHEN** the database refuses the next attempt of the status write for good
- **THEN** the run emit receives one `run_completed` event, and it comes before the revoke
- **AND** the `revoke-run-auth` step revokes the authorization and emits nothing

#### Scenario: A cancel after the charge close of a failed write leaves the run end to the canceler

- **GIVEN** a status write that the database refused for good, and a `close-running-charge` step that completed
- **WHEN** an engine cancel of the parent lands before `revoke-run-auth`
- **THEN** the `revoke-run-auth` step throws the engine cancel before it emits
- **AND** the body emits no `run_completed` event, revokes no authorization, and records no run end in the engine

#### Scenario: A failed status write records the run end

- **WHEN** the database refuses the status write of `persist-final-status` for good
- **THEN** after the emit and the revoke, the body records its run end in the engine
- **AND** the record holds the status and the error of the failed write, and the results of the charge close and the revoke

#### Scenario: A failed commit after the emit, then a cancel, keeps two run ends

- **GIVEN** an attempt of the status write that emits `run_completed` and whose commit then fails
- **WHEN** an engine cancel of the parent lands before the next attempt
- **THEN** the body stops with the engine cancel, and it records no run end in the engine

#### Scenario: A won or a refused write records no run end

- **WHEN** the status write of `persist-final-status` changes the row, or changes nothing
- **THEN** the body records no run end in the engine

#### Scenario: A failed record does not stop the body

- **GIVEN** a status write that the database refused for good
- **WHEN** the record of the run end fails with an error that is not a cancel
- **THEN** the body logs the failure, and it continues with its next terminal step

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
When the write fails with an error that a later try is known to pass, the step MUST try
again with backoff, and with no limit of the tries. Examples are a lost
connection, a deadlock, and a server that stops. The first wait is 1 second, and
each next wait is two times the wait before it, up to 10 seconds. Thus a run whose
database is away waits for it, and its row, its charge, and its authorization stay
open for that time. A cancel of the workflow MUST stop the retries. A refused write
MUST NOT retry.

Each other error of the write MUST have 5 tries in total, with the same waits. An
example is a statement with no permission. Such an error can also pass, because a
pooler refuses a login with codes of its own. After the fifth one, the step SHALL
log the failure with the `runId` and status, without masking the workflow error. It
MUST NOT fail, and it MUST give a failed result. A replay MUST give the same result.
The body MUST then take the failed-write path of "The body owns the end of the run
unless the canceler wins the row".

An exception that is no failed write is a defect. It counts as one of these 5 tries,
and the fifth one fails the step.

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
the outcome metric of each step whose open row its transaction ended. The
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
- **WHEN** the database refuses the status write of `persist-final-status` for good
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

#### Scenario: The status write waits for the database

- **GIVEN** a `running` run row, and a database that is away for 20 attempts of the status write
- **WHEN** the database answers again
- **THEN** the row holds the status of the run, and the same step closes the charge and revokes the authorization one time
- **AND** the body records no run end in the engine

#### Scenario: An error that no rule knows

- **GIVEN** a `running` run row, and a database that refuses 4 attempts of the status write with an error that no rule knows
- **WHEN** the database takes the fifth attempt
- **THEN** the row holds the status of the run, and the same step closes the charge and revokes the authorization one time

#### Scenario: A defect at the end

- **WHEN** each try of the status write throws an exception that is no failed write
- **THEN** the body fails after 5 tries, the row stays `running`, and a cancel ends the run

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

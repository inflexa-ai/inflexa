## Purpose

Defines the observable contract for how a DBOS `executeAnalysis` run reaches a
terminal state — the full terminal-status set, how partial results are rescued
rather than discarded, how a suspension is made resumable, and
the ordering guarantees around the single finalisation hook.

The central design choice is that **terminal state is derived, not asserted by
step bodies**. `collectAndComplete` is the one block that finalises run-level
state on every path (success, fail-fast, external cancel, synthesis failure,
and a suspension). Step bodies never call `updateRunStatus`; they let
errors propagate, and the parent's `try`/`finally` structure guarantees
`collectAndComplete` runs last. This keeps the run row, the running charge, the
run authorization, and the terminal stream part consistent under DBOS recovery,
because each finalisation side effect runs inside a named `DBOS.runStep` and
replays from cache instead of repeating.

A run is **not all-or-nothing**. `deriveFinalStatus` maps the completed / failed
/ canceled step counts onto a five-value status so a run that produced real
outputs before a failure is preserved as `partial` rather than thrown away as
`failed`. The durable-runtime contract (scheduler, fail-fast cascade, child
cancellation) is owned by the harness-durable-runtime spec; this spec covers the
terminal transition those mechanisms feed into.

## Requirements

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

### Requirement: collectAndComplete is the single finalisation hook

Within the `executeAnalysis` body, `collectAndComplete` MUST be the only block
that writes the terminal run-level state. One writer acts outside a workflow
body: the run canceler, after an engine cancel of the parent or for a run whose
workflow is dead (see the `run-cancellation` capability).
An engine cancel of the parent stops its body, thus `collectAndComplete` does
not run on that path. `collectAndComplete` MUST run on each terminal path of
the body:

- success
- a run with step failures, which drains the scheduler loop and usually ends `partial`
- the budget halt
- a canceled step, while the parent itself continues
- synthesis failure
- a refused charge open (see "The run opens its charge through a gate before a step starts")
- an error that the body throws at any other point, for example a workspace root that does not resolve (see "A body that throws ends its run")

Within it, the status write, the charge close, and the run-authorization revoke
MUST each run inside a named `DBOS.runStep`. When the status write changes the
row, the charge close and the revoke MUST run inside the same step as the write,
`persist-final-status`. When the status write is refused or fails, the charge
close and the revoke MUST each run in their own named step,
`close-running-charge` and `revoke-run-auth`. The requirement "The body owns the
end of the run unless the canceler wins the row" gives the reason. The body MUST
log a failure of one of these acts, and it MUST NOT roll back the side effects
that did succeed. There SHALL be NO separate `onError`-style hook racing it; child
step bodies SHALL NOT call `updateRunStatus` or any run-fail helper directly.

`RunCharge.close` and `RunAuthorizer.revoke` are notices (see the `host-hooks`
capability). If a notice gives an `err`, `collectAndComplete` MUST log the reason
at the error level. The terminal status of the run MUST NOT change, and the other
steps of `collectAndComplete` MUST still run.

`collectAndComplete` MUST close the running charge with the outcome that matches
the terminal status:

- `{ kind: "ok" }` for `"completed"` and `"partial"`
- `{ kind: "error" }` for `"failed"`
- `{ kind: "canceled" }` for `"canceled"`

On its genuinely-terminal paths (success, runs with step failures, a canceled
step, synthesis failure) `collectAndComplete` SHALL additionally sweep the
run's still-`pending` step rows to `skipped` (stamping `completed_at`) in its
own named `DBOS.runStep`, so a finished run never advertises steps that read as
still waiting to start — including dependents that were never dispatched
because an upstream step failed or blocked. A sweep-step failure SHALL be logged
without rolling back the other finalisation side effects, matching the hook's
non-rolling-back rule.

#### Scenario: Step bodies do not write run status

- **WHEN** a child workflow body encounters an error
- **THEN** the body lets the error propagate (it does not write `cortex_runs.status`)
- **AND** the parent's `collectAndComplete` owns the run-status transition

#### Scenario: A partial finalisation failure is non-rolling-back

- **WHEN** the charge close succeeds but `RunAuthorizer.revoke` gives an `err`
- **THEN** the revoke failure is logged with the `runId` and reason
- **AND** the already-closed charge and already-written status are not rolled back

#### Scenario: A charge close failure does not change the run status

- **WHEN** `RunCharge.close` gives an `err` on a terminal path
- **THEN** `collectAndComplete` logs the reason of the `err` at the error level
- **AND** the written run status does not change, and `collectAndComplete` still revokes the run authorization

#### Scenario: Unreachable dependents are swept to skipped

- **GIVEN** a plan `A → B → D` and `A → C → E` where B failed, D was therefore never dispatched, and C and E completed
- **WHEN** `collectAndComplete` runs after the scheduler loop drains
- **THEN** D's seeded `pending` row reaches `status="skipped"` with `completed_at` stamped and the run finalises `partial`

#### Scenario: A suspension preserves pending rows

- **GIVEN** a run whose step waits in `paused`, with unstarted steps seeded `pending`
- **WHEN** the pause lasts
- **THEN** `collectAndComplete` does not run, and the `pending` rows are left untouched for the resumed run

### Requirement: A body that throws ends its run

When the body throws an error that is not an engine cancel, the run MUST end through `collectAndComplete`, and then the body MUST throw the error again, thus the workflow record is `ERROR`. The run row MUST NOT stay `running` behind the ended workflow. A run with no completed step MUST be `failed`. A run with a completed step MUST keep the status of its steps, thus a retry of a `partial` run keeps that work. The subscribed threads MUST get `run.failed`. The error of the row MUST be a fixed text, and the log MUST hold the cause, because the cause can name an internal path.

Before `collectAndComplete`, the body MUST stop the steps that still run: it cancels their workflows, deletes their pauses, aborts their open asks, and settles their rows as `canceled`. It MUST also cancel the active turn of the run agent and free its thread.

#### Scenario: The workspace root does not resolve

- **GIVEN** a run whose workspace root does not resolve
- **WHEN** its body runs
- **THEN** the run row is `failed`, the charge is closed with `{ kind: "error" }`, and the run authorization is revoked
- **AND** the next launch of the plan starts a run

#### Scenario: The body throws after a step completed

- **GIVEN** a run with a completed step and a step that did not start
- **WHEN** the body throws
- **THEN** the run row is `partial`, and the threads that follow the run get `run.failed`

#### Scenario: The dispatch of a step throws while a different step runs

- **WHEN** the body throws while the workflow of a step runs
- **THEN** that workflow is canceled, no step row of the run stays `running`, and the run row is `failed`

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

### Requirement: Disabled synthesis is a successful terminal path

When `ExecuteAnalysisInput.synthesisEnabled` resolves false, the parent SHALL
skip synthesis without treating the absence of a synthesis outcome as a
failure. `collectAndComplete` SHALL derive terminal status from the ordinary
step outcomes and SHALL still close the charge, revoke owned authorization,
persist terminal state, and emit the terminal run event.

#### Scenario: One ad hoc step completes

- **GIVEN** an ad hoc run whose only step completed and whose synthesis is disabled
- **WHEN** `collectAndComplete` runs
- **THEN** the run reaches `completed`
- **AND** no synthesis failure or missing-synthesis error is recorded

### Requirement: The run opens its charge through a gate before a step starts

`validateAndInit` MUST open the running charge through `RunCharge.open`, in a
`DBOS.runStep` named `open-running-charge`, before the parent starts a step.
`RunCharge.open` is a gate that gives no value (see the `host-hooks` capability).
The parent MUST NOT start a step before the charge opens.

If `RunCharge.open` gives an `err` with `suspend: false`, `collectAndComplete`
MUST set the run status to `"failed"`, with the reason of the host as the failure
reason. It MUST NOT derive that status from the step counts.

If the `err` has `suspend: true`, the run MUST pause at the gate with the cause
`host` and the reason of the host (see the `work-pause` capability). After the
resume, `validateAndInit` MUST open the charge again.

#### Scenario: A refused charge fails the run before a step starts

- **GIVEN** a `RunCharge` whose `open` gives an `err` with `suspend: false`
- **WHEN** `executeAnalysis` opens the running charge
- **THEN** no step starts, and the run row reaches `"failed"` with the reason of the host as its error
- **AND** `collectAndComplete` revokes the run authorization

#### Scenario: A refused charge with a suspension suspends the run

- **GIVEN** a `RunCharge` whose `open` gives an `err` with `suspend: true`, and then `ok`
- **WHEN** `executeAnalysis` opens the running charge, and the user resumes the run
- **THEN** no step starts before the second open, and the steps start after it
- **AND** the run row stays `running`, and the status of the analysis does not change

### Requirement: The run row exists before the body of the workflow runs

The `cortex_runs` row and the start of its `executeAnalysis` workflow SHALL commit in one transaction, for either mode of `execute_analysis` (refer to the run-launch capability). The workflow body's `validateAndInit` SHALL NOT insert the row. Because the row always pre-exists, `collectAndComplete` always has a row to finalise.

`RunAuthorizer.authorize` is a gate (see the `host-hooks` capability). It runs before that transaction. If `authorize` gives an `err`, `execute_analysis` MUST write no run row and MUST start no workflow, for each value of `suspend`. No work exists yet, thus the refusal does not pause (see the `work-pause` capability). `execute_analysis` MUST NOT mark the analysis. The tool result MUST carry the reason of the host.

#### Scenario: Plan mode commits the row with the workflow

- **WHEN** `execute_analysis` plan mode is invoked for a validated plan with no active run
- **THEN** it authorizes the run, and then one transaction inserts the `cortex_runs` row with `status = "running"` and a bare-UUID `runId` and starts `executeAnalysis` under that same `runId`

#### Scenario: Ad hoc mode launches by invocation identity

- **WHEN** `execute_analysis` ad hoc mode has persisted its internal plan
- **THEN** it launches the invocation-derived `runId` through the same transaction
- **AND** a second delivery of the invocation gives that run, authorizes nothing, and starts nothing

#### Scenario: Run authorization failure never starts a workflow

- **WHEN** `runAuthorizer.authorize` gives an `err` with `suspend: false`
- **THEN** no run row and no `executeAnalysis` workflow exist, and the tool result carries the reason of the host

#### Scenario: A run authorization refused with a suspension leaves no run

- **WHEN** `runAuthorizer.authorize` gives an `err` with `suspend: true`
- **THEN** no run row and no `executeAnalysis` workflow exist, and the tool result carries the reason of the host
- **AND** the status of the analysis does not change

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
- **AND** `data-run-completed` carries the fixed note of a failed run agent, with no text of the error, and the workflow record is `SUCCESS`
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

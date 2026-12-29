# Design

## Context

- `ProvRecorder` has `record`, which waits until the database keeps the facts, and `recordIn`, which keeps them in the transaction of an act. The first content of an `eventId` stays.
- Three writers can end the row of a run: the body (`persist-final-status` in `workflows/execute-analysis.ts`), the run canceler (`endRun` in `execution/run-canceler.ts`), and the launch of a retry, which ends the paused run that it continues (`startRun` in `tools/execute-analysis.ts`). The condition `status = 'running'` of their write selects one of them.
- When the write of the body fails for good, the body does the end of the run without its row, and it leaves its end as a workflow event for the canceler (`run-end-record.ts`).
- The launch and the start of the workflow are one transaction (`startRun` in `tools/execute-analysis.ts`).
- The provenance events of today (`emitProvenanceGuarded`, `emitGuarded`) go to each host until its cutover. This change does not touch them.

## Goals / Non-Goals

**Goals:**

- The log has each approval, start, and end of a run and of its steps, one time, after each crash.
- The rows of the ledger and the log never disagree about the status of a run or of a step.

**Non-Goals:**

- The files, the commands, and the reads of a step. They come with the end of the step, in the next change. Until then, `step_reads` says `cut` for each step.
- The acts of a chat and of a report.
- The cutover of a host, and the removal of the events of today.

## Decisions

### The writer that ends a run also ends its open steps

A step can end with no last write of its row: a child that died before the write, or one that a cancel cut. Today the canceler ends such rows after the end of the run, in two statements of their own, and the body never ends them. Thus a step can read as `running` for all time in a run that ended.

`endOpenSteps` replaces the two statements (`sweepPendingStepExecutions` and `cancelRunningStepExecutions`). In one statement, a `pending` row becomes `skipped`, and a `running` row becomes `canceled`, or `failed` when the caller says so. Each writer calls it in the transaction of its write of the run. The body gives the steps that it saw as `failed` or `blocked`, from its last state of each step. The set of failed steps that decides the status of the run is a different value: in a body that failed, it also holds each step that the end cut. `endOpenSteps` gives the steps that it ended, and the caller counts the outcome of these steps only. Thus each step is counted one time, by the writer that ended its row.

One statement has no gap between the two cases. A step that writes its start at the same time holds the lock of its row: the statement waits, and then it sees the row as `running`. If the statement is first, the step waits, and then its write changes nothing (see "A step row ends one time").

If the statement fails, the row of the run does not end, and a second cancel does the two. Before, no later cancel could end the steps of a run that ended.

The canceler ends steps in this transaction only. When its write is refused, the writer that won the row ended them. When its transaction fails, the steps stay open with the row, because the second cancel emits the end of each step that it finds open. A second place that ended them after a failure lost these events.

Two steps of the body end open steps and write no row of the run: `settle-running-steps` in a body that failed, and `sweep-pending-steps` after a status write that the database refused for good. The two keep no fact: the writer that later ends the row reads the ended steps. They use `endOpenStepsOfRun`, which takes the lock of the run row first. Thus each writer that ends more than one step holds that lock.

A step that the body saw as failed is `failed`, also when the body itself fails. A step that the end of the run cut is `canceled`.

### Only a running run gets a step row

A seed or a first write of a step can commit after the end of the run: the engine cancel does not stop a statement that is on its way. Its row was then open for all time. Thus `seedStepExecutions` and `insertStepExecution` insert from the row of the run, which must be `running`, and they read it with `FOR SHARE`. If the write comes first, the end of the run waits, and then it ends the new row. If the end comes first, the write waits, and then it inserts nothing.

### Each transaction that ends a run has its own level and limits

The pool of a host can have another default level than READ COMMITTED. An ordinary race of a cancel and a step then gives a serialization error, and the stop fails. A host can also have no limit for a lock wait. Thus `lockRun` is the first statement of each of these transactions. It sets READ COMMITTED, a limit of 10 s for a lock wait, and a limit of 30 s for a session that is idle in the transaction. The last one ends the locks of a process that is gone. `recordPause` and the purge hold the same row, and now a first write of a step waits for them too. Thus the two have the same limits.

### The rows are the state, and one function makes the facts of an end from them

`runEndFacts` reads the row of the run and the rows of its steps, and it gives the facts in this order:

1. `run_started`, from the row, with the folders `unknown`. When the body kept its start, this is a copy and changes nothing. When a cancel ended the run before its body started, it is the only start.
2. For each started step, `step_completed` and `step_reads` with the reason `cut`. A step that kept its own reads keeps them.
3. `run_completed`, with the name of the writer.

A started step has a `started_at`, is not the row `synthesis`, was not reused from another run, and has an end that is not `skipped`. A `blocked` step is `failed` in the log, because the log knows three ends of a step.

The function takes the end of the run from the row. The body gives only its own time, the one of its checkpoint. The events of today have the same time, and a wait for the database does not move it.

When no parse accepts a step row, the facts are the start and the end of the run, with no step, and the diagnostics have one error. The row of the run ends then, as it did before this change. A read that the database does not answer is an error of the transaction.

### An end is in the log only when its transaction ended the row

This rule has no exception. `finishRunEnd` in `execution/run-facts.ts` is the only code that keeps the end of a run. Its caller ended the row in the same transaction and holds the lock of the row. It ends the open steps, reads the rows, and calls `recordIn`. The three writers call it:

- **The body**, after the write of its status.
- **The canceler**, after the write of `canceled`, or of the status that the body recorded.
- **The launch of a retry**, after the write of `canceled` to the paused run. The new run reads the completed steps of the paused run after that. A refused fact rolls the launch back, and the paused run stays paused.

A failed transaction leaves the run and its steps as they were. A refused write keeps nothing, because the other writer has the end. Thus the log has one end of a run, and its status is the one of the row.

A first design had three places that kept an end with no write of the row: the failed path of the body, the workflow that ends the work of a paused run, and the body of its retry. Each one needed a loop or a flag that said which source was correct, and each repair of one of them made a new defect.

### The body waits for the database at its end

The body has no writer after it. Thus `persist-final-status` tries again. The waits are 1, 2, 4, and 8 s, and then 10 s for each next one. The error decides how many tries there are:

| Error | Tries |
| --- | --- |
| One that a later try is known to pass (`canPassLater` in `lib/db-result.ts`) | No limit |
| Each other error of the database | 5 in total, as before this change, and then the failed path |
| A throw out of the transaction. It is a defect and no failed write | The same 5, and then the step fails |

A list of codes can say that a later try passes. It cannot say that none does: a pooler refuses a login with codes of its own, for example `XX000`, and answers the next one. Thus an error of the status write that is not in the list never ends the wait at its first try. The engine has a read of its own between two tries, and there such an error ends the wait at once (see the risks).

The start of the body has a wider rule, the one of the recorder: each error of a login is a wait with no limit. The end does not take that rule, because a role with a wrong right then holds the charge open until a cancel.

- A cancel ends the wait. The engine looks for a cancel before each try, and the canceler does not wait for the body: it ends the row in some milliseconds.
- A stop of the harness ends the wait. The workflow stays `PENDING`, and the next process does the step again.
- The row, the charge, and the mandate stay open for that time, because the same step closes them.

A probe with the real engine showed the three.

After the fifth of the other errors, for example of a statement with no permission, the body takes the failed path. It closes the charge, revokes, and records its end for the canceler, as before this change. It keeps no fact of the end: the row says `running`, and the log has no end. The canceler that later ends the row keeps the end, with the name `external` and the status of the record.

### The workflow that ends the work of a paused run ends no row

The launch ended the row, the steps, and the facts. The workflow `end:{runId}` does the other acts of the end: the cancel of the workflows, the leases, the acts at the host, and the events of today. It takes the steps that the launch ended as the steps that it cut. Only `endOpenSteps` writes `canceled`, and the launch is its only caller for a run that was paused until then. Thus each `canceled` row is one of these.

When that workflow gives up, the body of the retry logs it and goes on, as before this change. No fact and no row depends on it.

### The start waits, and the question for the folders has a limit

The body asks the host for the folders that the run can see. A failure, or no answer in 30 s, gives `unknown`. Then it waits for `record`. Thus no step starts with no start of its run in the log. The two are plain calls in the body, and a recovery does them again. No DBOS operation is new, thus a run from before this change goes on, with no `DBOS.patch`.

An error of `record` says that the harness stops. The body throws it. DBOS ended its own pool before the recorder stops, thus no outcome of the workflow can be written. The workflow stays `PENDING`, and the next process does the work again. A probe with real processes showed it, and a test does it with the real body and `bootHarness`.

### The person of a run has one source

The launch puts the person into the input of the workflow (`launchedBy`), with the value that it writes to `user_id`. The body does not take the person from the session of the run, because an authorizer can give a session of another user: the local authorizer always says `local`. A run from before the field has no person in its input, thus its start is a gap with the reason `no-person`.

### A fact has no duration of the run

`run_completed` has no `durationMs`. The start and the end are in the log, each with its time, and the two writers would subtract two different starts: the row has the time of the launch, and the body has the time at which it started. `step_completed` has the duration of the row, because the log has no start of a step.

### A step row ends one time

`updateStepExecution` and the upsert `insertStepExecution` change only a row with no `completed_at`. A cancel can end a row while the step does its last write, and also while the step writes its start. Without the condition, the row changes after the log has its status. `recordStepModels` has the same condition, because a late reply of a model would change the models that the log has.

A reused step is `completed` with no `completed_at`, because it did not end in this run. No condition covers this row. It needs none: the run never starts the step, and `endOpenSteps` takes only the rows that are `pending` or `running`.

`updateStepExecution` says if the row changed, as `updateRunStatus` does. The step counts its outcome only then, because the writer that ended the row counted it.

### No person, no start

`user_id` of an old row can be empty. The fact then has no person, and `entryOf` gives a gap with the reason `no-person`. The reasons of today do not fit: `refused` says that the content was wrong, and `interrupted` says that nobody knows what occurred.

### One optional value brings the recorder to its callers

`bootHarness` makes the recorder before the assembly, and it gives it to `assembleCoreRuntime` as a second parameter. It is no field of `CoreRuntimeDeps`, because a host never makes one. The assembly gives it to the launch, to the body, and to the canceler. `record` and `recordIn` work before the start of the recorder, thus a recovery that DBOS starts at its launch can keep facts.

With no log of the host, the value is absent. Then no code reads a row for the log, and no code asks the host for the folders.

### The time of a snapshot comes after the mark

The design of `snapshot-the-provenance-log` says that the quiet time starts when a row gets its mark. The code sets it before the mark, thus a mark that fails at each pass moves the time at each pass. It also sets it for a gap that the log had already. Now it sets the time after the mark, and not for such a gap.

## The responsibility map

These rows are new. The rows of the archived designs of `provenance-recorder` stay. The numbers E13, E17, and E18 are not used: they were the exceptions to E3.

| # | Rule | Place | Test |
| --- | --- | --- | --- |
| E1 | `plan_approved` is in the transaction of the launch, and only there | `startRun` in `tools/execute-analysis.ts`, after `insertRun` | A launch with an approval, one with none, and one that rolls back |
| E2 | `run_started` is kept before the first step starts. The question for the folders has a limit of 30 s, and a failure gives `unknown` | `runPlan` in `workflows/execute-analysis.ts` | Two folders. A port that fails, and one with no answer. A database that is away: no step starts |
| E3 | An end of a run is in the log only when the same transaction ended its row and its open steps. A refused write keeps nothing, and a failed transaction changes nothing | `finishRunEnd` in `execution/run-facts.ts`, called by `persist-final-status`, by `endRows` in `execution/run-canceler.ts`, and by `startRun` in `tools/execute-analysis.ts` | A fact that the database refuses one time, for each of the three writers: the row stays as it was, and the next try ends it. The body and a cancel wait for the row at one time, in the two orders: one end. A second cancel emits each end of a cut step |
| E4 | One function makes the facts of an end from the rows. A step row that no parse accepts costs the ends of the steps, and not the end of the run | `runEndFacts` in `execution/run-facts.ts` | A completed, a failed, a blocked, and a canceled step have their end. The row `synthesis`, a reused step, a skipped step, and a step that never started have none. A row with an unknown status: the start, the end, and one error. Steps that the database does not give: an error |
| E5 | An ended run has no open step, and the log has the status and the models of the row. No write changes a row that has an end | `endOpenSteps` in the transaction of each writer, `updateStepExecution`, `insertStepExecution`, and `recordStepModels` | A cancel and then the last write of the step, and a cancel and then its first write. A late reply of a model. A step whose child died before its last write, in a run that ends by itself and in one whose body fails, also when the first end of its steps fails |
| E6 | The body waits for the database at its end, with no limit while a later try is known to pass, and for 5 tries of the other errors. Then it keeps nothing, and the canceler that ends the row keeps the end | `FINAL_STATUS_RETRY` and `isLastOtherTry` for `persist-final-status`, and `canPassLater` in `lib/db-result.ts` | More refusals than any fixed limit of before, and then one end with the count of each step. One refused login with the code `XX000`, and then one end. A fifth try that passes after a long wait. The waits. A cancel during the wait: one end from outside, and the body does nothing more. A refusal for good: 5 tries, no end in the log, and one from the cancel. A throw: 5 tries |
| E7 | A run that a cancel ends before its body starts has its start and its end | `runEndFacts` for the canceler | A cancel before the first operation of the body |
| E8 | A stop during `record` leaves the workflow `PENDING`. The next process does the work again, and the log has each fact one time | the throw in `runPlan`, the retries of `persist-final-status`, and the order of `runShutdownSequence` | Two real processes with the real body and `bootHarness`: a stop while the body waits at its start, and one while it waits at its end |
| E9 | The recorder never stops a run for a defect of a fact. A fact whose row and whose gap the table refuses for good, and a fact of an analysis whose id is no UUID, are in no row: `recordIn` gives `ok`, the run goes on, and the diagnostics have one error | the recorder (a gap, or `a fact is lost`) | A summary of the plan with a lone surrogate: the run goes on, and the log has a gap. The lost fact: the tests of the recorder |
| E10 | A run from before this change goes on | No new DBOS operation | The operations of a run with a recorder and with none are the same list |
| E11 | A cancel that did not end the run is visible as a failure, and the person can stop it again | `work.stop` in `app/work.ts`, and the text of the terminal app | The end of the steps fails: the row is `running`, `finalStatus` is `running`, `work.stop` rejects, and a second stop ends the run and its steps |
| E12 | A run with no person has a gap for its start and for its approval, with the reason `no-person`, and never an invented person | `mappedOf` in `provenance/event-map.ts` | A row with no `user_id`, and a cancel of it: one gap, and the end of the run. An empty user id for each of the two facts |
| E14 | Each step is counted one time, by the writer that ended its row. For the launch of a retry, the workflow `end:{runId}` counts them (see the risks) | the callers of `updateStepExecution` and of `endOpenSteps` | A cancel before the last write of a step, and a last write between the read of the canceler and its transaction: one outcome each |
| E15 | A run that ended gets no new step row | `seedStepExecutions` and `insertStepExecution` insert from the row of the run, `running` and `FOR SHARE` | The seed and the first write against the end of the run, in the two orders, with sessions that wait |
| E16 | A transaction that ends a run or its steps does not depend on the default level or the limits of the host | `lockRun` as its first statement: `endRows`, `persist-final-status`, `endPausedRun`, `endOpenStepsOfRun` | A cancel that waits for the last write of a step on a host with REPEATABLE READ. The limits: the tests of `lockRun`, and of the two other holders of the lock of a run, `recordPause` and the purge |
| N4 | (new place) The quiet time starts after the row got its mark, and a gap that the log had already does not start it | `sendRows` in `provenance/recorder.ts` | A mark that fails at each pass, and a gap that the log has with another content |

**Access:**

| Caller | Action | Owner of the data | Answer |
| --- | --- | --- | --- |
| The launch, the body, the canceler | keep facts of the analysis of the run | the analysis of the run | The id of the analysis comes from the input of the launch or from the row, never from a request. A person is an opaque id |

**Copies:** none. The rows are the state, and the facts come from them in the same transaction.

**Concurrency:**

| Pair | Result |
| --- | --- |
| The end of the body and a cancel | The lock of the row of the run. The second write is refused and keeps nothing |
| A cancel and a step that still runs | The lock of the row of the step. If the step writes first, the log has its status. If the cancel writes first, the write of the step changes nothing (E5) |
| A cancel and the first write of a step | The lock of the row of the run. If the cancel comes first, the row is `skipped`, and the write of the step changes nothing: the step has no end. If the step comes first, the cancel waits, and then it ends the step |
| A cancel and the seed of the steps | The lock of the row of the run. If the cancel comes first, the seed inserts nothing. If the seed comes first, the cancel ends its rows |
| A stop of the harness and the wait of the body for the database | The step has no result, thus the next process does it again. The two processes give one name to the end |
| A cancel and the wait of the body for the database | The canceler takes the row between two tries. The next try of the body does not run, and the body keeps nothing |
| The failed path of the body and a cancel | The body keeps nothing. The log has one end, the one of the cancel. Its status is the one of the record when the body recorded its end, and `canceled` when the cancel came first |
| The launch of a retry and a cancel of the paused run | The lock of the row of the run. The second one finds a row that ended: a launch starts nothing. A cancel that reads the row after the launch gives `already_terminal`. A cancel that read it before gives `canceled`, and the new run goes on, as before this change. The log has one end |
| Two cancels | The lock of the row of the run. The second one is refused |
| The start of the body and the end of the canceler | The two have one name for `run_started`. The later insert waits for the first one, and it is a copy |
| The order of the locks | the row of the run, the rows of its steps, `cortex_prov_events`. The body, the canceler, the launch of a retry, and the purge take them in this order. The purge takes the rows of the steps in no order. This is safe, because each writer of more than one step of a run holds the lock of the row of the run. The facts of an end come in the order of the steps in the run and not of their ids. This is safe, because each writer of the end of a run holds the lock of its row |
| The end of a run and a purge of its analysis | The purge locks each run before it deletes a step. Before, it deleted the steps first, thus a deadlock with the new transaction was possible (reproduced). If the purge comes first, the write of the run changes nothing |
| A write of the steps of a run and a purge | The lock of the row of the run. If the purge comes first, the run has no row: the seed and the first write of a step insert nothing, and an end finds no step. If the write comes first, the purge waits, and then it deletes the rows |

**Questions for the user:** none. A canceled step that stays `canceled`, a cancel that fails as one, and the end with no steps after a failed read are approved (2026-12-29). The end of an open step in a run that ends by itself is the same rule for the other writer. The wait of the body for the database, with a charge that stays open for that time, is preliminary (2026-12-29): the user gets it with the merge.

## Risks / Trade-offs

- [The end of a step is in the log only at the end of its run] → a reader of an export in the middle of a run does not see the ended steps. Accepted (2026-12-29), because one list at the end needs no second rule for a run that stops in between.
- [The write that ends a run now also needs the read of the rows and the insert of the facts] → a defect of a fact is a gap, a step row that no parse accepts costs only the ends of the steps, and an error that a later try is known to pass is a wait. A cancel does not end a run with such a step row, as today, because the canceler reads the same rows before each cancel.
- [The body waits for the database with no limit] → the run reads as `running` and its charge is open until the database answers or a person cancels. Before, the body gave up after 15 s, closed the charge, and left the row `running` until a person canceled it. The engine keeps the error of each try in memory, one for each 10 s.
- [Between two tries, the engine reads the cancel state in the same database, with a list of errors of its own that is shorter than ours] → when that read meets an error outside that list, the body leaves at once. Examples are a refused login (class 28), an absent database (3D), a fault of the system (58), `57014`, `25006`, and each code that no rule knows, for example the `XX000` of a pooler. The row stays `running` and the charge stays open. A cancel ends the run, and so does the next launch of the same plan. When the engine could not write its error, the workflow stays `PENDING`, and the next process ends the run. The log has the end then. This hole is older than this change, and its repair is in the engine.
- [A COMMIT whose answer is lost] → the next try finds a row that ended, and the body completes the acts of the end. The log is complete, but the steps that the lost commit ended are not counted. The same is true for a fifth try whose error hides a commit: the body takes the failed path, and its record for the canceler has no reader. In the canceler, the charge and the mandate stay open. This hole is older than this change.
- [A host turns its log on between the end of a run in its row and a replay of its body] → the replay keeps the start, and the end comes from the checkpoint with no fact. The window is one crash in the seconds after the end.
- [A retry that a process of the release before this change launched, and whose end runs on this release] → the open steps of the paused run stay open, and the log has no end of it. The window is some seconds at an upgrade.
- [A crash in the workflow that ends the work of a paused run] → its recovery emits the events of today again, and it counts the cut steps again. When that workflow gives up, no step is counted. An open `synthesis` row of a paused run is never counted, as before this change. The rows and the log are correct, because the launch wrote them. Accepted, because only the metric and the events of today are wrong, and each host leaves these events at its cutover.
- [The end of a step has the clock of the database, and the end of the run has the clock of the host] → a step can end some milliseconds after its run. The order of the entries in the log is correct.
- [A run that is open when a host turns its log on] → the log has its start and its end, and not its approval.

## Context

A retry already is one transaction: it locks the plan, inserts the run row, and enqueues the workflow (`launchWith`). The unique index permits one `running` run of a plan, thus a paused run blocks its own retry today. The run canceler ends a run in many steps outside of a transaction, and it stops at a row that is terminal.

## Decisions

- **Paused means that the run credential is suspended.** `suspendedSql` already has this test: a live workflow of the run waits in `paused`, and no resume reached it. A run with one paused step and a step that still runs is paused, because the credential serves the two. The step that runs is cut, the same as by a stop. A run that only waits in `retrying` is not paused. A person can hold it first.
- **The row decides.** The transaction of the launch locks the row of the source run, tests the pause, and writes `canceled`. A resume writes its messages in the transaction that holds the same lock (`sendInTransaction` of DBOS), thus they commit with it. After a resume, the test finds the message and the retry loses. After a retry, the resume finds a terminal row and loses.
- **A retry that loses gives `plan_already_running`.** The source run is the active run of the plan, and the refusal exists.
- **One workflow ends the earlier run.** The transaction of the launch enqueues it beside the new run, with an id from the earlier run. Thus DBOS brings it back after a crash, one id gives one execution, and no lock and no marker is necessary. A step of the new run would need a second caller for a new run that a person stops, and the two could act at the same time. An act before the commit would end a run whose retry can still fail. The revoke uses the stored session of the earlier run, as `endDeadRun` does, thus no live credential goes into a durable state.
- **The new run waits for that end,** thus the two runs never work at the same time.
- **The end has its own queue.** An operator can limit the queue of the runs. A paused run holds its place there until its end, thus an end in that queue could wait for itself.
- **The purge takes the workflow of the end** with the run, because its id comes from the run id.
- **`retriedBy` is a read and not a column.** `retried_from_run_id` has an index, and a second column could disagree with it.
- **No `DBOS.patch`.** The new step runs only for an input with `endsRunId`, and no earlier version writes that field.

## Risks

- Between the commit and the first step of the new run, a step of the earlier run can still work for a short time. It writes into the folder of its own run. If it completes after the commit, the new run runs that step again.
- If each attempt to end the earlier run fails, its workflows stay until an operator cancels them. The log has the error. A charge or an authorization that the host refuses to end stays open, as after a stop, and the log names it.

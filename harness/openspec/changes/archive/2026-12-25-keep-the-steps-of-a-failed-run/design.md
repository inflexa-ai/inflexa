## Context

See proposal.md for the reason. `completedStepsOf` maps each `completed` step row of a run to the run that ran it, and `retryRun` calls it for each source status but `failed`. No document gives a reason for that exception.

A run becomes `failed` with completed steps in two ways:

- The run agent fails before the end of the steps. The body cancels the steps that run and forces the status.
- The workflow of the run is dead, for example after too many recoveries. The next launch of the plan ends the run.

## Goals / Non-Goals

**Goals:** one rule for each source status, and one count that agrees with it.

**Non-Goals:** a retry of a dead run whose row is still `running`, a change of what `completed` means, and a new column.

## Decisions

**`completed` is sufficient, thus no new check.** The step workflow registers its artifacts and writes `completed` after that. A failed registration fails the step. A file that the host did not store is in `files_not_stored` of the step row, and each reader of a reused step reads that column already. Thus a step of a failed run obeys the rule of a partial run with no code for it.

**The count is its own read, `countStepsKeptByRetry(pool, analysisId, runIds)`.** It gives a map with an entry for each run that a retry accepts, and the entry can be 0. A run with no entry has no retry. Alternatives:

- A field of `RunStepCounts` and of the run progress. Then each reader of a progress list, for example the attention read, pays for the test of a pause, and two statements carry the rule.
- A count that the host makes from the step rows. Then each host has a copy of the rule.

**The read decides who has a retry in the same statement.** A run qualifies when it has a plan, and it is `failed`, `partial`, `canceled`, or paused. The test of a pause is the SQL text that `isRunPaused` uses. The list of the statuses is one constant, which `isRetryableRunStatus` uses too.

**The count excludes the row `synthesis`.** The ledger of a run holds one row for each plan step and that row, thus the rest are the plan steps.

## Risks / Trade-offs

- [The count of a paused run can grow while a sibling step still runs] → The launch reads the steps again under the lock of the run. The count is a fact of its read, not a promise.
- [A failed run whose steps all completed starts a run that dispatches no step] → A partial run whose synthesis failed does this today. The run agent writes the synthesis. A test covers it for a failed run.
- [The count says 0 for a run that failed before its first completed step] → It is correct: the retry is possible and keeps nothing.

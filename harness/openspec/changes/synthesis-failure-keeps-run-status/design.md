# Design

## Context

`runExecuteAnalysisBody` waits for the outcome of the run agent after the scheduler, then calls `collectAndComplete` with `forceFailed: synthesisError !== null`. The outcome `failed` comes from two places in the run agent: `failRun` (a turn that threw, at any time) and `deliver` (a synthesis turn with no outcome). `failRun` also cancels the running steps. Thus "the run agent failed" mixes a cut of the compute with a failure of only the synthesis.

## Goals / Non-Goals

**Goals:**
- Tell a failure before the end of the steps from a failure after it, with no new state.
- Keep the replay of a run that started before the change.

**Non-Goals:**
- A retry of the synthesis only.
- A change of a contract type. `RunCompletedPart.note` and the `synthesis` DAG entry already carry text and an error.

## Decisions

- **The discriminator is the outcome mark at the end of the steps.** The step `run-agent.steps-ended` already runs after the scheduler and before the wake of the synthesis turn. It reads `cortex_analysis_threads.run_outcome` there. Only `failRun` can set the mark before the end of the steps, because `deliver` runs only after the end. `failRun` writes the mark before it cancels the steps, thus a step that the failure canceled cannot end the scheduler before the mark exists. The end-of-steps item holds the classification, and a recovery of the step reads it from the item, thus a synthesis that failed after the item committed is no early failure. Alternative: read the counts of canceled steps. Rejected: a run agent that fails while no step runs cancels nothing, and a step can be canceled for other reasons.
- **One status rule.** With no early failure, the body passes no override, `deriveFinalStatus` gives the status, and the body does not throw. A `canceled` run (a step canceled by a person) stays `canceled`, and its retry reuses its completed steps. With an early failure, the body forces `failed` and throws, as before.
- A turn that fails after the scheduler ended and before `run-agent.steps-ended` reads the mark counts as early. The window is one step, and the result is the earlier behavior.
- **The note.** `data-run-completed` gets a fixed note, with no text of the error: a provider error can hold a URL or a key. The ledger and the log hold the reason. For a `partial` run, the note holds the partial text and the fixed text.
- **The recorded field is the version marker, not a patch.** A run that recorded `run-agent.steps-ended` before this change replays a result with no `runAgentFailed`, and the body reads the absence as an early failure: the old rule, with its recorded operations (`run.failed`, `data-run-failed`, the throw). A run that recorded the field ran the new code at that step, thus each later operation is new. A `DBOS.patch` after the wait would add nothing: it gives `true` to an old run that waited at the upgrade, and the absent field already keeps that run on the old rule.
- **The mark is read before the item of the end exists.** A turn that is active can take the `run.steps.ended` item at a step boundary and fail its synthesis. A read after the item would see that mark and fail the run.
- **The mark comes before the cleanup, and the send after it.** `failRun` marks the outcome, cancels the steps, ends the open asks, and then sends the outcome. A failed cleanup is logged, and the send still runs. A cancel of the workflow passes through, and the turn throws its own error after `failRun`.
- **The reason is cleaned one time.** The body removes each NUL character from the reason of the run agent before each write, because Postgres refuses NUL in text and in `jsonb`.

## Risks / Trade-offs

- [A consumer reads `status = failed` as "the synthesis failed"] → The spec and the PR name the change. `synthesis_status` is the authority.
- [A `completed` run with a failed synthesis is not retryable through `retryRun`] → Intended. The retry of the synthesis only is a later change.

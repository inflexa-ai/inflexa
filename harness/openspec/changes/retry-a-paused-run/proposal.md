## Why

Only the person whose credential a paused run holds can resume it. Another person with write access can only stop the run, and the finished steps then need a second action to be of use. The refusal of the resume does not name the person who can resume, thus an app cannot tell whom to ask.

## What Changes

- `retryRun` takes a paused run. In one transaction, it ends the paused run and starts a new run from the finished steps, under the credential of the person who retries. A failed start leaves the run paused, and a resume at the same moment wins or loses.
- One workflow, which starts in the same transaction, ends the work of the earlier run. The new run waits for it before its first step.
- **BREAKING:** the refusal of `WorkSurface.resume` has a `cause`, `other_person` with the `userId` of the person who can resume, or `renewal_refused`.
- Each waiting workflow of a `Work` carries its `userId`.
- `CortexRunRow` gives `retriedBy`, the newest retry of the run and its person.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `run-retry`: the retry of a paused run, and the link from the earlier run to the new one.
- `run-launch`: a start can name the run whose row its caller ended.
- `analysis-purge`: the purge takes the workflow that ended a run.
- `work-pause`: the refusal of a resume, the person of each wait, and the lock of a resume of a run.
- `run-cancellation`: the end of a run that a retry ended.

## Impact

`src/app/retry-run.ts`, `src/app/work.ts`, `src/tools/execute-analysis.ts`, `src/execution/run-canceler.ts`, `src/workflows/execute-analysis.ts`, `src/state/runs.ts`, and `src/state/paused-work.ts`. No migration: the index on `retried_from_run_id` exists. A host that refuses a retry of a paused run itself must drop that check. The CLI changes one sentence, because its one person can always resume.

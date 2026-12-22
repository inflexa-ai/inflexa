## Why

A launch writes the row of a run first, then authorizes, then starts the workflow. A crash or a fault between these steps leaves a `running` row with no workflow. Four mechanisms repair that window: a table of retry attempts, a dispatch token with a claim, an advisory lock for each plan, and a repair at the boot. The repair at the boot also leaves the mandate of the run active. DBOS 5.9 can enqueue a workflow in a transaction of the caller, thus the window does not have to exist.

## What Changes

- The run row, its run agent, the subscription of its thread, and the start of its workflow commit in one transaction. The authorization runs before it.
- The attempt id of a retry is the id of its run. A launch with the id of an existing run gives that run.
- The table of the attempts, the dispatch token, the claim, the renewal, the reopen, the advisory lock of a plan, `setRunMandate`, and the boot repair of the runs go.
- **BREAKING** `RunAuthorizer.authorize` gives `{ runSession, mandateId }`, and the harness writes the mandate id to the run row. `dispatchToken` leaves its input.
- **BREAKING** `retry_attempt_pending` leaves the refusals of a retry. A second equal request waits for the first one, and gets its run.
- **BREAKING** The pool of a host must be on the system database of DBOS. The boot fails with a clear error if it is not.
- A launch that the host refuses to authorize leaves no run. Before, it left a `failed` run in the list.
- The body of the run emits the `approve-plan` event with its session. A crash after the commit loses no approval.
- `inflexa run --plan` launches through `launchPlanRun`, and its copy of the launch goes.

## Capabilities

### New Capabilities

- `run-launch`: the transaction of a launch, its idempotency, the one active run of a plan, and the requirement on the pool.

### Modified Capabilities

- `plan-approval`: the order of the launch, no run after a refused authorization, and the source of the approval event.
- `run-retry`: the attempt id is the run id, and the dispatch protocol goes.
- `harness-durable-runtime`: the boot loses the repair of the runs, and gets the check of the database.
- `run-state-persistence`: `insertRun` gives a value for a collision, and `setRunMandate` goes.
- `workflow-failure-lifecycle`: a refused authorization writes no row.
- `harness-session-model`: `authorize` gives the mandate id.

## Impact

- `tools/execute-analysis.ts`, `app/retry-run.ts`, `app/approve-plan.ts`, `execution/run-launcher.ts`, `execution/run-authorizer.ts`, `workflows/execute-analysis.ts`, `state/runs.ts`, `runtime/boot.ts`, one migration, and the deletion of `state/retry-attempts.ts`.
- A host changes its `RunAuthorizer`, its mapping of the retry refusals, and its sink of the approval event.
- The release has a downtime and clears the running workflows, thus no code serves a run of the earlier release.

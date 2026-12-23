# Proposal

## Why

A purge reads the runs of an analysis one time, and then it deletes their workflows and their rows. A run that a launch commits after that read keeps its workflow, and the purge deletes the row that names it. When the launch overlaps the deletes, the thread of the run agent and the subscription of the run can also stay. No later purge reaches this state. The launch now commits the row of a run and its workflow in one transaction, and one lock can make it serial with the purge. Thus the purge can find such a run before it deletes a row.

## What Changes

- The transaction of a launch and the transaction that deletes the rows first lock the row of the analysis. A launch then commits before the deletes, or it waits and finds no plan.
- After the lock, the transaction reads the runs again. A run that the first read did not find ends the purge with an error, before it deletes a row. A second purge finds that run, its workflow, and its rows.
- The lock of the plans in the purge goes, because no launch runs beside the deletes.
- A thread that has no row gets no subscription to a run. Thus a launch that waited for the purge leaves nothing that names the deleted chat thread.

## Capabilities

### Modified Capabilities
- `analysis-purge`: a run that starts during a purge stays reachable.
- `run-launch`: the lock of the analysis.

## Impact

- Code: `harness/src/state/purge-analysis.ts`, `harness/src/state/plans.ts` (`lockForLaunch`), `harness/src/state/run-subscriptions.ts` (`subscribeThread`).
- A host can get an error from a purge that overlaps a launch, and it calls the purge again. The workflows that the purge collected are gone then, the same as for each failure of the delete transaction. A host that stops the work first sees no change. The CLI refuses a delete while work runs.

# Proposal

## Why

The profile of an index root commits its claim and then starts its workflow. A crash between the two leaves a row with no workflow. The code repairs this by hand: a loop of two writes in the trigger, a compensation for each failed start, a grace of 60 seconds, a reconcile at each boot, and two columns that remember how an attempt ended. A run already starts in the transaction of its row (`run-launch`). The profile can do the same.

A second gap: nothing limits how many profiles run at one time. A host that opens each drive after a release starts them all.

## What Changes

- **BREAKING** The trigger claims the row and enqueues the workflow in one transaction. The end of a profile writes the result and enqueues the next attempt in one transaction. The refusal `launch_failed` goes.
- **BREAKING** `CoreRuntime.reconcileIndexRootProfiles` goes. A row whose workflow ended reads as `failed`, and the next trigger claims it.
- **BREAKING** `RunLauncher.launch` goes, because nothing calls it any more. `launchWith` can commit its rows with no start, and it takes the queue and the priority of the start.
- The profiles have a queue of their own with a limit for all replicas. The host gives the limit, and the default is 4. A trigger can give a priority.
- A removal revokes the authorization of a profile that still waited in the queue, and no next attempt escapes it.
- The columns `ended_by` and `end_requested` go.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `index-root-data-profile`: the start, the end, the queue, the dead workflow, and the removal.
- `run-launch`: a launch that commits rows and starts nothing, and the queue of a start.
- `harness-durable-runtime`: a tool starts a run with `launchWith`.

## Impact

- Harness: `tasks/index-root-profile.ts`, `state/index-root-profiles.ts`, `execution/dbos-run-launcher.ts`, `runtime/assemble.ts`, one migration.
- CLI: the start sweep of the sources loses its reconcile.
- A managed host, in the same release: it stops its call of the reconcile at the boot, and it can give the limit and the priority.
- It needs the change `launch-in-one-transaction`, and the change `remove-analysis-profile`, because the profile of an analysis is the other caller of `RunLauncher.launch`.

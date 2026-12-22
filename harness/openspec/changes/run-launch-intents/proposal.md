# Proposal

## Why

A launch of a plan run reserves the run row, authorizes the run, and then starts its workflow. A process that stops between the authorization and the start leaves a `running` row with no workflow. DBOS has nothing to recover, and no launch payload survives, thus the run does no work. Only the boot repair ends it, and only when a boot comes more than 5 minutes after the launch.

## What Changes

- The run launcher keeps a **launch intent** in a new table from the moment before the start of a plan run until the workflow exists. The intent holds the workflow input, the dispatch token, and the executor that wrote it.
- The boot of the same executor claims each run whose intent it wrote, and starts its workflow under the original run id. A run whose start fails at the boot becomes `failed`.
- The boot repair leaves a run with a current intent to the executor that wrote it. The repair also runs on the timer that sweeps the background calls. Thus a run whose process stopped before the intent ends without another boot.
- `LaunchOptions` of the `RunLauncher` gets an optional `dispatchToken`. A launch with a token keeps an intent. A launch with no token (a data profile) works as before.

## Capabilities

### New Capabilities
- `run-launch-recovery`: what happens to a plan run whose process stops between its reservation and its workflow start.

### Modified Capabilities
- `harness-durable-runtime`: the boot sequence gets the step that starts the runs of the launch intents, and the orphan repair spares a run with a current intent and also runs on the sweep timer.
- `run-retry`: the repair ends a run whose workflow ended before it recorded its claim, also when the boot claimed the run or its intent stays.

## Impact

- Harness: a new migration, `src/state/`, `src/execution/run-launcher.ts`, `src/execution/dbos-run-launcher.ts`, `src/runtime/boot.ts`, `src/tools/execute-analysis.ts`.
- CLI: `src/modules/harness/dev/run.ts` and `scripts/crash_recovery/` (change `run-launch-intents` in `cli/openspec`).
- Hosts: the migration only adds a table. An older image that runs continues, but it cannot boot after the migration, the same as after each earlier one. A host needs a stable `executorId`, which DBOS recovery already needs.

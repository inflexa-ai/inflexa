## Why

`inflexa run --plan` holds a copy of the launch of the harness. The copy writes no run agent, thus the run that it starts fails. The harness now commits the row of a run together with its workflow, and it binds that launch on the runtime. The copy has no reason to exist.

The crash recovery suite permits one known divergence: a kill between the row of a run and its workflow. That window does not exist any more.

## What Changes

- `inflexa run --plan` launches through `launchPlanRun` of the runtime. The copy of the launch and its own link pass go.
- A plan whose step names an agent that is not available is refused before a run exists. Before, the run started and the step failed.
- A launch that fails leaves no row of a run.
- The crash recovery suite kills the process directly after the commit, and the run must complete. The list of the known divergences and the metrics of the launch window go, thus each trial must pass.
- The suite ends its admin pool before it removes its own Postgres container.

## Capabilities

### Modified Capabilities

- `analysis-run-launch`: the launch of the harness replaces the copied sequence.
- `plan-intake`: no replicated trigger flow stays.
- `sigkill-crash-recovery-verification`: the kill directly after the commit resumes, and no divergence is known.

## Impact

- `src/modules/harness/dev/run.ts`, `src/modules/harness/runtime.ts`, `src/modules/harness/plan_intake.ts`, and `scripts/crash_recovery/`.
- The change needs the harness change `launch-in-one-transaction`.

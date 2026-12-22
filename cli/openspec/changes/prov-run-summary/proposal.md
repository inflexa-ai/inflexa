## Why

No command tells what one run did (issue #1101). `prov lineage` starts at a file and follows the edges of that file. The kernel has `computeReachable`, and the cli does not call it.

## What Changes

- `inflexa prov run <analysis> [runId]` shows what the provenance records of one run, or lists the recorded runs when no run is given.
- `GET {A}/provenance/runs` and `GET {A}/provenance/runs/:runId` serve the command.

## Capabilities

### New Capabilities

- `prov-run-summary`: the records of one run, and the command and the routes that show them.

### Modified Capabilities

- `cli-core`: the rule for an ambiguous analysis reference also names `prov run`.

## Impact

- `cli/src/modules/prov/run_summary.ts`, the provenance routes, the client, and the registry of the commands.
- The rendering helpers of `cli/src/modules/prov/lineage.ts` are now shared.
- No change to the recorder, the stored document, or the kernel.

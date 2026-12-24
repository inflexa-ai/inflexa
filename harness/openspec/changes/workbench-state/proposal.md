## Why

The workbench of an analysis holds the open tabs of a person and the view of each tab. A person who comes back, or who opens a second window, must find that workbench again. Two hosts give the same routes for it, thus the store belongs to the harness.

## What Changes

- A new table `cortex_workbench_states` holds one state for each person and each analysis, with a revision and a format number.
- A read gives the state of one person in one analysis, or nothing.
- A write names the revision that its caller read. A stale write changes nothing and gives the current revision. A state above 256 KiB, or with more than 100 levels, changes nothing and gives its own error.
- The package root exports the read, the write, and the limit for the routes of a host.
- The purge of an analysis removes the states of each person.

## Capabilities

### New Capabilities

- `workbench-state`: the kept state of the workbench of a person in an analysis, its revision rule, and its size limit.

### Modified Capabilities

- `analysis-purge`: the footprint of an analysis includes its workbench states.

## Impact

- `src/state/workbench-states.ts` (new), one migration, `src/state/purge-analysis.ts`, and `src/index.ts`.
- Additive. A host adds its routes. No route and no client is in this change.

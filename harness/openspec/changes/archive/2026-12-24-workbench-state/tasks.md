## 1. The table and the store

- [x] 1.1 The migration of `cortex_workbench_states`. Verify: the migrator runs on an empty schema, and `purge-analysis.test.ts` names the new table as not listed.
- [x] 1.2 `src/state/workbench-states.ts`: the read and the write. Verify: `workbench-states.test.ts` has a test for each scenario of `workbench-state`.
- [x] 1.3 The exports in `src/index.ts`. Verify: `workbench-states.test.ts` imports them from the package root.

## 2. The purge

- [x] 2.1 `purge-analysis.ts` deletes the rows of the analysis. Verify: `purge-analysis.test.ts` seeds and counts the table.

## 3. Checks

- [x] 3.1 The types, the lint, the format, and the tests of `src/state` pass.

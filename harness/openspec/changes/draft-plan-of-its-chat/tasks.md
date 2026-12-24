## 1. The store

- [x] 1.1 The migration and `src/state/plans.ts`: the rule, `viewer`, and the ad hoc mark. Verify: `plans.test.ts` has a test for each scenario of the store.

## 2. The readers

- [x] 2.1 `approve-plan.ts` and the launch in `execute-analysis.ts`. Verify: `approve-plan.test.ts` and `draft-plan.test.ts` start nothing for a second person before a run, and start a run after it.
- [x] 2.2 `read-plan.ts` and `show-plan.ts`. Verify: `draft-plan.test.ts` calls each tool for a second person, before and after a run.
- [x] 2.3 The ad hoc plan stores its chat. Verify: `draft-plan.test.ts` reads it after a refused launch.

## 3. Checks

- [x] 3.1 The types, the lint, the format, and the tests of the changed folders pass.

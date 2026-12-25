## 1. The retry of a failed run

- [x] 1.1 Red tests: in `src/app/test/retry-run.test.ts` a failed run gives its completed steps, and in `src/workflows/__tests__/dbos/test/run-pause.test.ts` a run whose run agent failed, a dead run, and a failed run with each step completed continue on the real engine. Verify that each one fails because the retry runs a completed step again
- [x] 1.2 Remove the exception for `failed` in `src/app/retry-run.ts`, and make its comments true. Verify that the tests of 1.1 pass

## 2. The count

- [x] 2.1 `countStepsKeptByRetry` in `src/state/step-executions.ts`, with one constant for the statuses that a retry accepts, exported from `src/index.ts` and `src/state/index.ts`. Verify with a test for each scenario, on a real Postgres
- [x] 2.2 The local server gives `retryKeepsSteps` (change `keep-the-steps-of-a-failed-run` in `cli/openspec`). Verify with the route tests

## 3. The end

- [x] 3.1 The typecheck, the lint, the format check, and `openspec validate --strict` of the two subsystems pass

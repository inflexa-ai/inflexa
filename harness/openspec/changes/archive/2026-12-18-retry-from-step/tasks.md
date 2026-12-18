# Tasks: Retry from step

## 1. Database layer
- [x] 1.1 Migration `20261217150000_record_reused_step_runs.ts`: nullable `reused_from_run_id` on `cortex_step_executions`, with a test.
- [x] 1.2 `StepExecutionRow.reusedFromRunId`, read by `queryStepsByRun`, written by `seedStepExecutions` for a reused row.

## 2. Retry from step (test-first)
- [x] 2.1 Failing tests: `partial` and `canceled` retries reuse completed steps, chained retry, `blocked` and `running` steps run again, `failed` retry reuses nothing, no completed step, status refusals.
- [x] 2.1a Failing tests: the seed of a downstream step names the reused paths, the scheduler dispatches only the unfinished steps, the snapshots show reused steps `completed`, the synthesis inputs hold the reused summaries and only the files of the reused steps.
- [x] 2.2 `retryRun` and the retry lineage accept `partial` and `canceled`, and collect `reusedStepRunById`.
- [x] 2.3 The workflow seeds the completed set and the ledger rows, and resolves the run of each reused step in the seed, the steps-ended item, and the synthesis inputs.

## 3. Docs and verification
- [x] 3.1 `harness/CLAUDE.md`: the `TurnReference` contract and where to extend it.
- [x] 3.2 Format, lint, typecheck, and the changed tests.

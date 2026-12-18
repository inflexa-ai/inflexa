# Proposal: Retry a partial or canceled run from its first unfinished step

## Why

`CoreRuntime.retryRun` retries only a `failed` run, and it runs the whole plan again. A `partial` or `canceled` run already holds completed steps whose outputs are valid. Running them again costs sandbox time and model tokens, and it changes nothing. A person who clicks Retry on such a run wants the run to continue from the steps that did not complete.

## What Changes

- `retryRun` accepts a source run with status `failed`, `partial`, or `canceled`. Each other status refuses with `run_not_failed`.
- A `failed` source runs the whole plan again (unchanged).
- A `partial` or `canceled` source reuses each DAG step that completed in the source run. The new run (a new `runId`) dispatches only the steps that did not complete: `failed`, `canceled`, `blocked`, `skipped`, `pending`, or an orphaned `running` step.
- A reused step keeps its files in `runs/{sourceRunId}/{stepId}`. Nothing is copied, and the source run is not changed. A chained retry resolves each reused step to the run that ran it.
- `ExecuteAnalysisInput.reusedStepRunById` maps each reused step to its run. The scheduler seeds the completed set with these steps. The seed of a step, the run agent, the synthesis checks, and the methods read the summary, the artifacts, and the methods of a reused step from its run.
- A versioned migration adds nullable `reused_from_run_id TEXT REFERENCES cortex_runs(run_id) ON DELETE SET NULL` to `cortex_step_executions`. The new run seeds each reused step as `completed` with `reused_from_run_id`.
- A reused step emits no `step_completed` provenance event, no step metric, and no billing event in the new run. The lineage is `cortex_runs.retried_from_run_id`, `cortex_step_executions.reused_from_run_id`, and the input paths of the downstream steps.

## Capabilities

### Modified Capabilities
- `run-retry`: retry a `partial` or `canceled` run from its unfinished steps, and record the reused steps.

## Impact

- `src/app/retry-run.ts`, `src/tools/execute-analysis.ts`, `src/workflows/execute-analysis.ts`, `src/execution/run-synthesis.ts`, `src/execution/run-methods.ts`, `src/agents/run-agent-turn.ts`, `src/state/step-executions.ts`, `src/state/schema.ts`, `src/state/migrations/`.
- Additive contract: `StepExecutionRow.reusedFromRunId`, `ExecuteAnalysisInput.reusedStepRunById`. The `run_not_failed` refusal now refuses only `running` and `completed`.
- No `prov-kernel` change. `@inflexa-ai/harness` ships in `0.60.0` with the turn references.

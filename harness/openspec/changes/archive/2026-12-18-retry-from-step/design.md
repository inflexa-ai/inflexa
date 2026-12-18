# Design: Retry from step

## Model

The retry keeps a new `runId`. The source run, its rows, its DBOS workflow, and its directories stay unchanged. A reused step is read in place at `runs/{sourceRunId}/{stepId}`. The sandbox mounts the analysis tree read-only at `/{analysisId}`, thus a downstream step reads the reused files with no copy.

`retryRun` reads the step ledger of the source run. For a `partial` or `canceled` source, each plan step with `status = 'completed'` maps to `reusedFromRunId ?? sourceRunId`. Thus a retry of a retry points at the run that ran the step. The map rides in the workflow input, thus a replay sees the same map.

A completed step has completed dependencies, because the scheduler dispatches a step only after its dependencies complete. Thus the map is closed under the dependencies, and the scheduler can seed its completed set with it. The run state of the scheduler, the opening observation, and each DAG snapshot show a reused step as `completed`.

The cutoff of the reuse is the read of the ledger in `retryRun`. A step that was still `running` in a `canceled` source at that read runs again in the new run, in its own directory. A late end of that step in the source run does not change the new run.

## Resolution of the run of a step

One rule: the run of step `s` is `reusedStepRunById[s] ?? runId`. These readers use it:

- `collectUpstreamHandoffs` (the seed of a step): the summary path, the work directory, and the artifacts.
- `putStepsEnded` (the run agent inbox): the summaries and the methods.
- `readRunMethods` and `inspect_run`: they read the reuse from the ledger, thus each caller (the cli route, the pin of a report) is correct.
- The steps-ended item names each reused step with the path of its summary, because no step item of the new run carries it.
- `synthesisInputsOf` (the synthesis checks): the summaries, and the file index membership. The membership holds the files of the new run and the files of each exact reused `(runId, stepId)` pair. A file of a step of the source run that is not reused stays out. When steps ran fresh and none of them indexed a file, the check stays off, as for a run with no index.

## Ledger

`cortex_step_executions.reused_from_run_id` records the run that ran a reused step: the value of the map, not the run that the retry replaces. Thus a chained retry reads the step in the run that holds its files. The seed of the new run writes the reused rows as `completed`. The seed is `ON CONFLICT DO NOTHING`, thus a replay writes nothing new.

## Durability

No workflow operation changes: the new reads are inside existing steps, and the seed of the completed set is pure code over the input. A run with no map behaves as before. Thus no `DBOS.patch` is necessary.

## Provenance

A reused step emits no `step_completed` event in the new run. The source run already emitted it. The signed document of the new run does not hold the reused steps. Accepted trade-off: no `prov-kernel` change.

## Launch

The launch resolves the executors, the templates, and the packages of the unfinished steps only. A reused step does not run again, thus an agent that left the catalog after the source run does not refuse the retry.

A step id is model text. Each lookup in the map takes an own key only (`stepRunId`), thus `constructor` names no run.

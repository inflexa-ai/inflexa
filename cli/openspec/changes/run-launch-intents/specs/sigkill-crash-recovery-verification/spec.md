# Spec Delta

## MODIFIED Requirements

### Requirement: Step-boundary battery kills and recovers real child processes across isolated trials
Each trial in the step-boundary battery MUST run in its own isolated temporary home directory and its own isolated Postgres database while sharing the baseline's fixed `analysisId` and `runId`. Each crash trial MUST terminate the first host child process with `SIGKILL` at its target boundary, spawn a fresh recovery host child process against the same home directory and database, and wait for a bounded terminal outcome.

#### Scenario: Checkpointed boundary recovers to completion under the original run id
- **WHEN** the suite sends `SIGKILL` to the launch host process after a checkpointed workflow operation or during an in-flight model request
- **THEN** the first process exits with signal `SIGKILL`, the restarted host process recovers the workflow under the original `runId`, and the run reaches a terminal status

#### Scenario: Uncheckpointed launch window is sampled and classified
- **WHEN** the suite sends `SIGKILL` after the launch intent of the run is stored and before the DBOS workflow row exists in `dbos.workflow_status`
- **THEN** the trial records `inLaunchWindow = true`, and the restarted host process starts the run under the original `runId` and brings it to the terminal status and the PROV document of the baseline
- **AND** the suite holds the workflow start until the kill lands, thus the trial does not depend on timing

#### Scenario: Multi-step execution exercises file tools, sandbox commands, and cross-step lineage
- **WHEN** the uninterrupted baseline completes
- **THEN** its stored PROV document contains analysis, run, step, file-tool call, sandbox command, and output file records across dependent steps where the downstream step reads an artifact produced by the upstream step

### Requirement: Structured summary table states all outcomes and permitted differences
The suite MUST emit a structured summary table covering every step-boundary trial, the aggregate metrics, the approval-pause arm checks, and the explicit list of permitted PROV differences normalized during comparison. The command MUST exit non-zero on any unexpected divergence, while permitting explicitly listed known divergences annotated with their tracking issue to be shown in full without failing the exit code. The list of known divergences MUST be empty while no tracked divergence is open.

#### Scenario: Summary output includes per-trial rows, aggregates, approval arm, and permitted differences
- **WHEN** the command completes
- **THEN** stdout contains a Markdown table with one row per boundary trial, an aggregate metrics section with all required measurements, an approval-pause verification table, and a permitted-differences disclosure section

#### Scenario: Known divergences match exact failure signatures and unexpected divergences fail the exit code
- **WHEN** a trial diverges and matches both the trial id and the expected failure signature of an entry in the explicit known-divergence list
- **THEN** the summary table displays the full divergence details annotated as `known (#<issue>)` and the command exits 0 if no unexpected divergence or approval-arm failure occurred
- **AND** when a trial exhibits any discrepancy outside its known-divergence signature, or any unlisted trial diverges, or the approval-pause arm fails, the command exits non-zero

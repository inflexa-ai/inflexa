## MODIFIED Requirements

### Requirement: Step-boundary battery kills and recovers real child processes across isolated trials
Each trial in the step-boundary battery MUST run in its own isolated temporary home directory and its own isolated Postgres database while sharing the baseline's fixed `analysisId` and `runId`. Each crash trial MUST terminate the first host child process with `SIGKILL` at its target boundary, spawn a fresh recovery host child process against the same home directory and database, and wait for a bounded terminal outcome.

#### Scenario: Checkpointed boundary recovers to completion under the original run id
- **WHEN** the suite sends `SIGKILL` to the launch host process after a checkpointed workflow operation or during an in-flight model request
- **THEN** the first process exits with signal `SIGKILL`, the restarted host process recovers the workflow under the original `runId`, and the run reaches a terminal status

#### Scenario: A kill directly after the commit of a run resumes
- **WHEN** the suite sends `SIGKILL` directly after the row of the run and its workflow commit, and before a step starts
- **THEN** the restarted host process starts the run under the original `runId`, and the run completes with the PROV document of the baseline

#### Scenario: Multi-step execution exercises file tools, sandbox commands, and cross-step lineage
- **WHEN** the uninterrupted baseline completes
- **THEN** its stored PROV document contains analysis, run, step, file-tool call, sandbox command, and output file records across dependent steps where the downstream step reads an artifact produced by the upstream step

### Requirement: Suite measures and aggregates durability and cost metrics
The suite MUST measure and report per-trial and aggregate resumption rate, PROV QName-set and canonical byte equality rates, repeated LLM calls and repeated LLM tokens, and wall-clock overhead relative to the uninterrupted baseline.

#### Scenario: Mid-flight LLM kill records repeated token cost
- **WHEN** `SIGKILL` terminates the host process while a model HTTP request is in flight before its durable step checkpoints
- **THEN** the parent-owned mock model server observes the repeated request on recovery and reports the exact repeated call count and repeated prompt plus completion token count

#### Scenario: Aggregate metrics cover the whole battery
- **WHEN** the step-boundary battery finishes
- **THEN** the summary reports the resumption rate, QName-set equality rate, canonical byte equality rate, raw-order equality rate, total and per-trial repeated LLM tokens, and wall-clock overhead in milliseconds and percent

### Requirement: Structured summary table states all outcomes and permitted differences
The suite MUST emit a structured summary table covering every step-boundary trial, the aggregate metrics, the approval-pause arm checks, and the explicit list of permitted PROV differences normalized during comparison. The command MUST exit non-zero on any divergence.

#### Scenario: Summary output includes per-trial rows, aggregates, approval arm, and permitted differences
- **WHEN** the command completes
- **THEN** stdout contains a Markdown table with one row per boundary trial, an aggregate metrics section with all required measurements, an approval-pause verification table, and a permitted-differences disclosure section

#### Scenario: A divergence fails the exit code
- **WHEN** a trial diverges from the baseline
- **THEN** the report shows its verdict as `DIVERGED` with each reason and each missing QName, and the command exits non-zero

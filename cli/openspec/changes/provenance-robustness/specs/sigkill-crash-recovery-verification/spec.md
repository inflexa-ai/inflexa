# Spec Delta

## MODIFIED Requirements

### Requirement: Step-boundary battery kills and recovers real child processes across isolated trials

Each trial in the step-boundary battery MUST run in its own isolated temporary home
directory and its own isolated Postgres database while sharing the baseline's fixed
`analysisId` and `runId`. Each crash trial MUST terminate the first host child
process with `SIGKILL` at its target boundary, spawn a fresh recovery host child
process against the same home directory and database, and wait for a bounded terminal
outcome.

#### Scenario: Checkpointed boundary recovers to completion under the original run id

- **WHEN** the suite sends `SIGKILL` to the launch host process after a checkpointed workflow operation or during an in-flight model request
- **THEN** the first process exits with signal `SIGKILL`, the restarted host process recovers the workflow under the original `runId`, and the run reaches a terminal status

#### Scenario: Uncheckpointed launch window is sampled and classified

- **WHEN** the suite sends `SIGKILL` after the run row and `cortex_run_launch_intents` row are persisted and before the DBOS workflow row exists in `dbos.workflow_status`
- **THEN** the trial records `inLaunchWindow = true`, restarts the host process, `bootHarness` resumes the run under its original `runId`, the run reaches `completed`, PROV matches the baseline byte-for-byte, and `verifyAnalysisIntegrity` returns `valid`

#### Scenario: Multi-step execution exercises file tools, sandbox commands, and cross-step lineage

- **WHEN** the uninterrupted baseline completes
- **THEN** its stored PROV document (materialized from `provenance_chain`) contains analysis, run, step, file-tool call, sandbox command, and output file records across dependent steps where the downstream step reads an artifact produced by the upstream step

### Requirement: Structured summary table states all outcomes and permitted differences

The suite MUST emit a structured summary table covering every step-boundary trial,
the aggregate metrics, the approval-pause arm checks, and the explicit list of
permitted PROV differences normalized during comparison. The command MUST exit
non-zero on any unexpected divergence. `KNOWN_DIVERGENCES` SHALL be empty once the
launch-window gap (#623) is resolved, so the uninterrupted baseline and all 9
crash trials (including `launch-window`) MUST pass strictly with exit 0.

#### Scenario: Summary output includes per-trial rows, aggregates, approval arm, and permitted differences

- **WHEN** the command completes
- **THEN** stdout contains a Markdown table with one row per boundary trial, an aggregate metrics section with all required measurements, an approval-pause verification table, and a permitted-differences disclosure section

#### Scenario: Known divergences match exact failure signatures and unexpected divergences fail the exit code

- **WHEN** `bun run test:crash-recovery` runs
- **THEN** `KNOWN_DIVERGENCES` is empty, all 9 trials (including `launch-window`) pass strictly with `integrityValid = true` and canonical PROV byte-equality, the approval-pause arm passes, and any unexpected divergence or approval-arm failure exits non-zero

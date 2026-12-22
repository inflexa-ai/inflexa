# sigkill-crash-recovery-verification Specification

## Purpose

Define the one-command `SIGKILL` crash-recovery and PROV byte-equality verification suite for multi-step analysis runs and pending tool-approval pauses, including `prov-kernel/SPEC.md`-compliant canonical comparison, recovery metrics, and structured summary reporting.

## Requirements

### Requirement: One command runs the full battery and approval-pause arm
The CLI package MUST expose a single command that runs the uninterrupted baseline, the `SIGKILL` step-boundary battery, and the approval-pause `SIGKILL` arm, and emits a structured summary table. The command MUST accept an external Postgres connection URL or start and remove an ephemeral Postgres container with `pgvector` when none is supplied.

#### Scenario: Running the suite with an ephemeral Postgres container
- **WHEN** an operator invokes the crash-recovery command with no external Postgres URL
- **THEN** the suite starts an isolated Postgres container, runs the baseline, the step-boundary battery, and the approval-pause arm, prints the structured summary table, and removes the container on exit

#### Scenario: Running the suite against an external Postgres server
- **WHEN** an operator invokes the crash-recovery command with `--pg-url` or `CORTEX_TEST_PG_URL`
- **THEN** the suite creates isolated per-trial databases on that server, executes all arms without starting Docker, and drops every database it created before exiting

#### Scenario: Writing machine-readable and Markdown report artifacts
- **WHEN** an operator passes `--json <path>` or `--md <path>`
- **THEN** the suite writes the structured JSON report or Markdown summary table to the requested path in addition to printing the table to stdout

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

### Requirement: PROV comparison enforces prov-kernel SPEC permitted differences without hiding divergences
The suite MUST compare each recovered run's stored SQLite PROV-JSON document against the uninterrupted baseline using the idempotency and canonicalization rules of `prov-kernel/SPEC.md`. Only the explicitly permitted differences MAY be normalized, and each normalized value MUST be validated for format before normalization.

#### Scenario: Permitted differences are validated and normalized
- **WHEN** comparing two PROV-JSON documents produced under the same `analysisId` and `runId`
- **THEN** the comparator validates and normalizes random lifecycle action ids (`inflexa:action-*`), `+00:00` ISO-8601 formal timestamps on lifecycle actions, runs, steps, and anonymous lifecycle relations (`prov:time`), wall-clock `inflexa:durationMs` typed integers on runs and steps, and anonymous blank-node relation ids (`_:idN`, keyed by canonical normalized record content after timestamp and action-id normalization)

#### Scenario: Command and call activities with formal times fail validation
- **WHEN** a `inflexa:cmd-*` or `inflexa:call-*` activity carries `prov:startTime` or `prov:endTime`
- **THEN** the comparator reports a spec violation rather than normalizing the timestamp away

#### Scenario: Real divergences are reported with exact diffs
- **WHEN** a recovered run has missing or extra QNames, differing attribute values, or differing command `inflexa:durationMs`
- **THEN** the comparator sets QName-set equality or canonical byte equality to `false` and lists the exact missing QNames, extra QNames, and differing records

#### Scenario: Signature and hash-chain integrity is reported independently
- **WHEN** `verifyAnalysisIntegrity` returns a non-valid status on a recovered run whose PROV-JSON document otherwise matches the baseline
- **THEN** the suite preserves QName-set and canonical byte equality results, reports `integrityValid = false` with the failure detail, and treats the trial as diverged

#### Scenario: Insertion-order drift is tracked separately from canonical byte equality
- **WHEN** a recovered run has identical canonical PROV-JSON bytes to the baseline but different section or record insertion order
- **THEN** the comparator reports canonical byte equality as `true` and raw-order normalized byte equality as `false`

### Requirement: Suite measures and aggregates durability and cost metrics
The suite MUST measure and report per-trial and aggregate resumption rate, PROV QName-set and canonical byte equality rates, repeated LLM calls and repeated LLM tokens, wall-clock overhead relative to the uninterrupted baseline, and the fraction of kills landing in an uncheckpointed launch window.

#### Scenario: Mid-flight LLM kill records repeated token cost
- **WHEN** `SIGKILL` terminates the host process while a model HTTP request is in flight before its durable step checkpoints
- **THEN** the parent-owned mock model server observes the repeated request on recovery and reports the exact repeated call count and repeated prompt plus completion token count

#### Scenario: Aggregate metrics separate checkpointed boundaries from launch-window kills
- **WHEN** the step-boundary battery finishes
- **THEN** the summary reports overall resumption rate, checkpointed-boundary resumption rate, QName-set equality rate, canonical byte equality rate, raw-order equality rate, total and per-trial repeated LLM tokens, wall-clock overhead in milliseconds and percent, and the fraction of kills that landed in an uncheckpointed launch window

### Requirement: Approval-pause arm verifies pending ask expiry and standing grant survival across SIGKILL
The approval-pause arm MUST spawn real child processes backed by Postgres, record a standing `always` grant before crashing, send `SIGKILL` while a separate tool-approval ask is `pending` in `cortex_asks`, restart the host process, and verify both post-crash outcomes.

#### Scenario: Pending tool-approval ask expires after SIGKILL and restart
- **WHEN** a child process opens a turn that raises a pending approval ask and receives `SIGKILL` while suspended in its durable approval wait
- **THEN** after restarting the host process, the ask row transitions from `pending` to `expired` and the pending-ask query returns no unresolved rows for that turn

#### Scenario: Standing always grant survives SIGKILL and auto-approves on restart
- **WHEN** an earlier ask for a grant key was answered `always` before `SIGKILL`
- **THEN** after restarting the host process, a new turn raising an ask for the same grant key and user executes the guarded tool without pausing, records a `resolved` ask row with reply `always`, and retains the row in `cortex_ask_grants`

### Requirement: Structured summary table states all outcomes and permitted differences
The suite MUST emit a structured summary table covering every step-boundary trial, the aggregate metrics, the approval-pause arm checks, and the explicit list of permitted PROV differences normalized during comparison. The command MUST exit non-zero on any unexpected divergence, while permitting explicitly listed known divergences annotated with their tracking issue to be shown in full without failing the exit code. The list of known divergences MUST be empty while no tracked divergence is open.

#### Scenario: Summary output includes per-trial rows, aggregates, approval arm, and permitted differences
- **WHEN** the command completes
- **THEN** stdout contains a Markdown table with one row per boundary trial, an aggregate metrics section with all required measurements, an approval-pause verification table, and a permitted-differences disclosure section

#### Scenario: Known divergences match exact failure signatures and unexpected divergences fail the exit code
- **WHEN** a trial diverges and matches both the trial id and the expected failure signature of an entry in the explicit known-divergence list
- **THEN** the summary table displays the full divergence details annotated as `known (#<issue>)` and the command exits 0 if no unexpected divergence or approval-arm failure occurred
- **AND** when a trial exhibits any discrepancy outside its known-divergence signature, or any unlisted trial diverges, or the approval-pause arm fails, the command exits non-zero

### Requirement: Child processes and ephemeral infrastructure are bounded and cleaned up
Every spawned child process MUST run under a bounded timeout watchdog, and the suite MUST kill any surviving child process with `SIGKILL` and clean up temporary homes and ephemeral databases or containers on normal exit, failure, or `SIGINT`/`SIGTERM`.

#### Scenario: Failure or timeout leaves no orphan child process or container
- **WHEN** a child process hangs past its bound or an unexpected error aborts a trial
- **THEN** the suite terminates the child with `SIGKILL`, removes the trial temporary home, drops the trial database or removes the ephemeral Postgres container, and exits with a non-zero status

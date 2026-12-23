## Purpose

Defines how a run's literature-grounded synthesis reports its outcome, so that a
skipped or failed synthesis is never indistinguishable from a clean success and
consumers never read a phantom `synthesis.json`.

Run synthesis has three terminal shapes: it produced a synthesis, it skipped
(no summaries to integrate, or the synthesizer reported a blocker), or it failed
(threw). Historically the two skip shapes returned an empty result silently — no
log, no distinct run status, no file — and `inspect_run` advertised a synthesis
path for any completed run regardless. This spec makes the outcome explicit: it
is classified, logged when it is a skip, recorded on the run ledger
(`run-state-persistence`, `workflow-failure-lifecycle`), and surfaced to
consumers, which key on the recorded outcome rather than the presence of a
mutable disk file. The disk `synthesis.json` remains the content store; the run
row is the authority on whether that content exists.

## Requirements

### Requirement: Run synthesis resolves to a classified outcome

Run synthesis SHALL resolve every terminal to a classified outcome instead of
flattening the non-fatal terminals to an empty result. The run agent sends this
outcome to the run workflow, and the run workflow records it. It SHALL be one of:

- `produced` — the run agent submitted a valid synthesis; `synthesis.json` is
  persisted and the findings are returned.
- `skipped_no_summaries` — no step submitted a summary; nothing to
  synthesize. The run workflow records it, and the call policy masks `submit`.
- `skipped_blocker` — the run agent called `report`; the carried reason is the
  reason of the report.
- `failed` — the synthesis turn and its salvage gave no outcome, or the turn
  threw; the outcome carries the failure reason. The run keeps the status that
  its steps give (per `workflow-failure-lifecycle`).

The outcome SHALL carry an optional human-readable `reason` for every non-
`produced` variant. The `produced` and `skipped_*` variants SHALL resolve
normally (no throw). A `failed` outcome does not change the run status by itself. The quick-display `findings` SHALL
remain empty for every non-`produced` outcome.

#### Scenario: Blocker resolves to a skipped_blocker outcome

- **GIVEN** submitted step summaries and a run agent that called `report` with a reason
- **WHEN** the run records the outcome
- **THEN** the outcome is `skipped_blocker` with `reason` = the blocker reason, `findings` is empty, and no `synthesis.json` is written

#### Scenario: No summaries resolves to a skipped_no_summaries outcome

- **GIVEN** no step that submitted a summary
- **WHEN** the steps of the run end
- **THEN** the outcome is `skipped_no_summaries`, `findings` is empty, and the run agent cannot call `submit`

#### Scenario: A valid submission resolves to a produced outcome

- **WHEN** the run agent submits a schema-valid, semantically-valid synthesis
- **THEN** the outcome is `produced`, `synthesis.json` is persisted under `runs/{runId}/`, and the findings are returned

### Requirement: inspect_run gates the synthesis path on the produced outcome

`inspect_run` SHALL advertise a `synthesisPath` (`runs/{runId}/synthesis.json`)
for a run ONLY when that run's `synthesis_status` is `produced` — never merely
because the run `status` is `completed`. For any other `synthesis_status`
(including NULL/unknown), `synthesisPath` SHALL be `null`. `inspect_run` SHALL
additionally surface `synthesisStatus` and, when present, `synthesisReason` in
the formatted run, so a consumer can distinguish "synthesis produced" from
"synthesis skipped/failed" without reading a file.

#### Scenario: Completed run whose synthesis was skipped advertises no path

- **GIVEN** a run with `status = "completed"` and `synthesis_status = "skipped_blocker"`
- **WHEN** `inspect_run` formats that run
- **THEN** `synthesisPath` is `null`, `synthesisStatus` is `"skipped_blocker"`, and `synthesisReason` is the recorded reason

#### Scenario: Completed run with produced synthesis advertises the path

- **GIVEN** a run with `status = "completed"` and `synthesis_status = "produced"`
- **WHEN** `inspect_run` formats that run
- **THEN** `synthesisPath` is `runs/{runId}/synthesis.json` and `synthesisStatus` is `"produced"`

#### Scenario: Legacy completed run with unknown synthesis advertises no path

- **GIVEN** a pre-migration run with `status = "completed"` and `synthesis_status = NULL`
- **WHEN** `inspect_run` formats that run
- **THEN** `synthesisPath` is `null` and `synthesisStatus` is `null`

### Requirement: inspect_run surfaces the synthesis row without a per-step summary path

`inspect_run` SHALL include the run-phase `synthesis` row in a run's step list
(so a consumer sees the phase and its status) but SHALL NOT emit a per-step
`summaryPath` for it: the synthesis phase is not a sandbox step and writes no
step summary. Its product is the run-level
`synthesis.json`, which `inspect_run` already surfaces as the run's
`synthesisPath` (gated on the produced outcome). Emitting a per-step path for
the synthesis row would point a consumer at a file that never exists — the same
stale-path failure the `synthesisPath` gating exists to prevent.

The `summaryPath` of a DAG step SHALL be the path of the `step_summary` row
that the step registered. A step with no such row ran before the summary role
existed, and its `summaryPath` SHALL be `runs/{runId}/{stepId}/output/summary.md`.

#### Scenario: The synthesis step row carries no summaryPath

- **GIVEN** a run whose `synthesis` row is `completed` alongside a completed DAG step
- **WHEN** `inspect_run` formats the run's steps
- **THEN** the DAG step carries `summaryPath = runs/{runId}/{stepId}/summary.md`, the `synthesis` row carries no `summaryPath`, and the run's `synthesisPath` is `runs/{runId}/synthesis.json`

#### Scenario: A step of an earlier version

- **GIVEN** a terminal run whose completed step registered no `step_summary` row
- **WHEN** `inspect_run` formats the run's steps
- **THEN** the step carries `summaryPath = runs/{runId}/{stepId}/output/summary.md`

### Requirement: A read gives the synthesis record of a run as the flat part

The harness MUST give a read of the synthesis record of a run. The read takes the read access of the host, a session of the analysis, and the run id. It MUST read `runs/<runId>/synthesis.json` of the own tree of the session through the port of the host, and it MUST read at most 1 MiB of the file. It MUST validate the text with the stored synthesis schema.

A read that fails, or that the host refuses, MUST give the failure as a value, thus a caller can read again. For a valid record, the read MUST give the flat `data-run-synthesis` part. That part MUST be equal to the part that the synthesis sink writes to the run stream for the same record.

The read MUST give `null` in these cases, and it MUST NOT throw:

- the run id can escape the run tree
- the file is absent
- the file holds more than 1 MiB
- the text is not JSON, or the JSON fails the stored synthesis schema

The read MUST NOT read the run row. The run row stays the authority on whether a synthesis exists, thus a caller decides from the recorded outcome if it reads the record. The report snapshot pin MUST read its records with the same path and the same bound, and it MUST take a failure as a failure of the pin. The run workflow MUST read the record again after a failure. When each read fails, the run MUST complete with a warning, with no synthesis part in its stream and no fold into the memory. The root barrel of the package MUST export the read.

#### Scenario: A produced record gives the stream part

- **GIVEN** a run whose synthesis wrote a valid `synthesis.json`
- **WHEN** a caller reads the record of that run
- **THEN** it gets the part that the run stream carries for that synthesis, with `type` `data-run-synthesis` and `id` `synthesis-<runId>`
- **AND** each finding of the part has its references

#### Scenario: A record that left the disk

- **GIVEN** a run whose `synthesis.json` is only in the storage of the host
- **WHEN** a caller reads the record of that run
- **THEN** it gets the part of that record

#### Scenario: A storage that does not answer

- **GIVEN** a host whose storage does not answer
- **WHEN** a caller reads the record of a run
- **THEN** it gets the failure, and not `null`

#### Scenario: A run whose storage does not answer at first

- **GIVEN** a run that produced a synthesis, and a host whose first read of the record fails
- **WHEN** the run ends
- **THEN** the stream holds the synthesis part, and the memory gets the synthesis

#### Scenario: A run whose storage never answers

- **GIVEN** a run that produced a synthesis, and a host whose reads of the record all fail
- **WHEN** the run ends
- **THEN** the run is completed, and a warning names the run

#### Scenario: No record on disk

- **GIVEN** a run with no `synthesis.json`
- **WHEN** a caller reads the record of that run
- **THEN** it gets `null`

#### Scenario: A record that fails the schema

- **GIVEN** a `synthesis.json` whose findings have no `references`
- **WHEN** a caller reads the record of that run
- **THEN** it gets `null`

#### Scenario: A record over the cap

- **GIVEN** a `synthesis.json` that holds more than 1 MiB
- **WHEN** a caller reads the record of that run
- **THEN** it gets `null`

### Requirement: The finding of the synthesis part carries its references

The contract `SynthesizedFinding` and its schema `SynthesizedFindingSchema` MUST carry the required field `references`. Each reference MUST carry these fields:

- `pmid`
- `citation`
- `relevance`
- `concordance`: `supports`, `contradicts`, `extends`, or `contextualizes`

A parse of a `data-run-synthesis` part with `RunSynthesisPartSchema` MUST keep the references of each finding. The schema MUST refuse a finding with no `references`.

#### Scenario: A parse keeps the references

- **GIVEN** a `data-run-synthesis` part whose finding has one reference with the concordance `supports`
- **WHEN** a consumer parses the part with `RunSynthesisPartSchema`
- **THEN** the parsed finding has that reference with each of its fields

#### Scenario: A finding with no references

- **WHEN** a consumer parses a `data-run-synthesis` part whose finding has no `references`
- **THEN** the parse fails

### Requirement: The synthesis step row records the classified outcome

The classified synthesis outcome SHALL be recorded as the terminal status of
the run's reserved `synthesis` row in `cortex_step_executions` (see
step-execution-tracking), in addition to the `cortex_runs` synthesis columns,
mapped onto the existing step-status vocabulary:

- `produced` → `completed`
- `skipped_no_summaries` → `skipped`
- `skipped_blocker` → `blocked`, with `blocked_reason` carrying the blocker
  reason — `blocked` (not `skipped`) because the run agent's `report`
  is precisely the ledger's "agent honestly declared it could not produce its
  deliverable", and flattening it to `skipped` would erase both the reason and
  the distinction from "nothing to synthesize"
- a `failed` outcome → `failed`, with `error` carrying the same reason string
  persisted to `cortex_runs.synthesis_reason` (no new information exposure
  beyond the run row's existing treatment)

This gives every ledger reader (TUI sidebar, `inflexa run`, `inspect_run`) the
synthesis phase and its terminal shape through the read path they already use;
`cortex_runs.synthesis_status` remains the authority consumers key on for
whether `synthesis.json` exists.

#### Scenario: Produced synthesis completes the row

- **WHEN** the run agent submits a valid synthesis
- **THEN** the `synthesis` row is `completed` and `cortex_runs.synthesis_status`
  is `produced`

#### Scenario: Blocker records blocked with its reason

- **GIVEN** the run agent called `report` with a reason
- **WHEN** the run finalizes
- **THEN** the `synthesis` row is `blocked` with `blocked_reason` = the blocker
  reason, and the run itself still resolves normally (a blocker is non-fatal)

#### Scenario: Thrown synthesis fails the row before the run

- **GIVEN** the synthesis outcome is `failed`
- **WHEN** the failure is recorded
- **THEN** the `synthesis` row is `failed` with `error` = the synthesis failure
  reason, stamped before the run row reports its terminal status — a reader watching the
  ledger sees which phase died

### Requirement: A non-fatal synthesis skip is logged

Each non-fatal skip path (`skipped_no_summaries`, `skipped_blocker`) MUST emit a `logger.warn` through the injected `Logger`, in the namespace `run-agent`. The record MUST carry `runId` and the skip reason as structured fields. A skip is an anomaly for an operator, thus it MUST NOT be silent in the logs. A `produced` outcome MUST NOT emit a skip warn. An identifier and a reason are structured fields, and the message text holds neither.

#### Scenario: A blocker skip warns with the reason

- **WHEN** the run records `skipped_blocker`
- **THEN** a `warn` record is emitted with `runId` and the blocker reason as fields

#### Scenario: A no-summaries skip warns

- **WHEN** the run records `skipped_no_summaries`
- **THEN** a `warn` record is emitted with `runId` and a `no-summaries` reason

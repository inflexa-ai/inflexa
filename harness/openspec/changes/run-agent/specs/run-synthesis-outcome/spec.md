# Spec Delta

## MODIFIED Requirements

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
  threw; the run fails (per `workflow-failure-lifecycle`), and the outcome
  carries the failure reason.

The outcome SHALL carry an optional human-readable `reason` for every non-
`produced` variant. The `produced` and `skipped_*` variants SHALL resolve
normally (no throw); only `failed` fails the run. The quick-display `findings` SHALL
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
  reason, stamped before the run row reports `failed` — a reader watching the
  ledger sees which phase died

### Requirement: A non-fatal synthesis skip is logged

Each non-fatal skip path (`skipped_no_summaries`, `skipped_blocker`) MUST emit a `logger.warn` through the injected `Logger`, in the namespace `run-agent`. The record MUST carry `runId` and the skip reason as structured fields. A skip is an anomaly for an operator, thus it MUST NOT be silent in the logs. A `produced` outcome MUST NOT emit a skip warn. An identifier and a reason are structured fields, and the message text holds neither.

#### Scenario: A blocker skip warns with the reason

- **WHEN** the run records `skipped_blocker`
- **THEN** a `warn` record is emitted with `runId` and the blocker reason as fields

#### Scenario: A no-summaries skip warns

- **WHEN** the run records `skipped_no_summaries`
- **THEN** a `warn` record is emitted with `runId` and a `no-summaries` reason

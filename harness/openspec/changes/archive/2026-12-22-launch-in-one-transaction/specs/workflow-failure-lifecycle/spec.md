## MODIFIED Requirements

### Requirement: The run row exists before the body of the workflow runs

The `cortex_runs` row and the start of its `executeAnalysis` workflow SHALL commit in one transaction, for either mode of `execute_analysis` (refer to the run-launch capability). The workflow body's `validateAndInit` SHALL NOT insert the row. Because the row always pre-exists, `collectAndComplete` always has a row to finalise.

`RunAuthorizer.authorize` is a gate (see the `host-hooks` capability). It runs before that transaction. If `authorize` gives an `err`, `execute_analysis` MUST write no run row and MUST start no workflow, for each value of `suspend`. No work exists yet, thus the refusal does not pause (see the `work-pause` capability). `execute_analysis` MUST NOT mark the analysis. The tool result MUST carry the reason of the host.

#### Scenario: Plan mode commits the row with the workflow

- **WHEN** `execute_analysis` plan mode is invoked for a validated plan with no active run
- **THEN** it authorizes the run, and then one transaction inserts the `cortex_runs` row with `status = "running"` and a bare-UUID `runId` and starts `executeAnalysis` under that same `runId`

#### Scenario: Ad hoc mode launches by invocation identity

- **WHEN** `execute_analysis` ad hoc mode has persisted its internal plan
- **THEN** it launches the invocation-derived `runId` through the same transaction
- **AND** a second delivery of the invocation gives that run, authorizes nothing, and starts nothing

#### Scenario: Run authorization failure never starts a workflow

- **WHEN** `runAuthorizer.authorize` gives an `err` with `suspend: false`
- **THEN** no run row and no `executeAnalysis` workflow exist, and the tool result carries the reason of the host

#### Scenario: A run authorization refused with a suspension leaves no run

- **WHEN** `runAuthorizer.authorize` gives an `err` with `suspend: true`
- **THEN** no run row and no `executeAnalysis` workflow exist, and the tool result carries the reason of the host
- **AND** the status of the analysis does not change

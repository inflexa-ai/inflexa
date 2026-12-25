## ADDED Requirements

### Requirement: A run summary tells what a retry keeps

Each run of `GET {A}/runs` and the run of `GET {A}/run/:runId` MUST carry `retryKeepsSteps`: the count of the plan steps that a retry of the run reuses, or `null` when no retry accepts the run. The synthesis MUST NOT count. The runs of one page MUST get the field from one grouped read of the harness. A failed read MUST NOT fail the response. Then the field MUST be absent, and the failure MUST go to the log.

#### Scenario: The kept steps of a page of runs

- **GIVEN** a failed run `r1` with two completed plan steps, a failed run `r2` with none, and a completed run `r3`
- **WHEN** a client lists the runs of the analysis
- **THEN** `retryKeepsSteps` is 2 for `r1`, 0 for `r2`, and `null` for `r3`
- **AND** the server sends one read of the kept steps for the page

#### Scenario: The kept steps of one run

- **WHEN** a client reads the detail of `r1`
- **THEN** `retryKeepsSteps` is 2

#### Scenario: A failed read of the kept steps

- **GIVEN** a read of the kept steps that fails
- **WHEN** a client lists the runs or reads one run
- **THEN** the server answers 200, and no run has `retryKeepsSteps`

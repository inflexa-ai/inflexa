## MODIFIED Requirements

### Requirement: One plan has one active run

The transaction of a launch MUST first lock the row of the analysis, thus a purge of the analysis does not run beside it. Then it MUST lock the row of the plan before it reads the newest run, thus the launches of one plan are serial. The unique index on the active run of a plan MUST refuse a second active run. A launch that loses MUST give the active run, and it MUST revoke its own authorization. A launch that gives an active run MUST subscribe its thread under the lock of the analysis. A subscription MUST need the row of the run and the row of the thread, both of the same analysis. A launch that finds no plan after its locks MUST give `plan_not_found`. Each lock wait of a launch, and of the write of its plan, MUST end after 10 s with an error.

#### Scenario: Concurrent launches of one plan

- **WHEN** 8 callers launch the same plan at the same time
- **THEN** one run row and one workflow exist, one result has `started: true`, and each other result names that run with `started: false`
- **AND** each authorization but the one of the run is revoked

#### Scenario: A rival run starts and ends during a launch

- **GIVEN** a launch whose caller saw no run of the plan
- **WHEN** a different run of the plan starts and ends before the transaction of the launch commits
- **THEN** the launch starts nothing, and its result names that run with `started: false`

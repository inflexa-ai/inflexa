## MODIFIED Requirements

### Requirement: Purge collects workflow identity before deleting the rows that carry it

`purgeAnalysis` MUST read the workflow ids of the analysis before it deletes the ledger rows that record them. Those rows are the only map from an analysis to its workflows. The purge MUST resolve these workflows:

- the run workflows from `cortex_runs.run_id`, which is the id of the parent workflow, with their descendants
- the workflow `end:{runId}` of each of these runs, which ends a paused run for its retry
- the data-profile workflows from the `dataprofile:{analysisId}:` id namespace
- the methods of its sandbox leases, with their descendants, from the `sandboxlease:{analysisId}:` id namespace

A method of a lease is not a descendant of the consumer of the lease, thus only its id namespace reaches it. A delete of `cortex_runs` before the purge reads its `run_id` values is a defect. It puts the largest part of the footprint out of reach for all time.

#### Scenario: Run identity is captured before the ledger is deleted

- **GIVEN** an analysis with recorded runs
- **WHEN** `purgeAnalysis` executes
- **THEN** the workflow ids are read from `cortex_runs` before those rows are removed, and the workflow footprint is reclaimed

#### Scenario: Data-profile workflows are reclaimed

- **GIVEN** an analysis that was profiled, producing workflows in the `dataprofile:{analysisId}:` id namespace
- **WHEN** `purgeAnalysis` completes successfully
- **THEN** those workflows and their dependent rows are gone

#### Scenario: The methods of a lease are reclaimed by its key

- **GIVEN** an analysis whose lease waits at its label gate
- **WHEN** `purgeAnalysis` completes successfully
- **THEN** the purge canceled the waiting method before it deleted the rows, and no method of the lease remains

#### Scenario: The workflow that ended a paused run is reclaimed

- **GIVEN** an analysis with a run that a retry ended
- **WHEN** `purgeAnalysis` completes successfully
- **THEN** the workflow `end:{runId}` of that run is gone

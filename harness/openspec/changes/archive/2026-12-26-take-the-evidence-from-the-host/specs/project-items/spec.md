## ADDED Requirements

### Requirement: The item of a link names its target

The item of a result that is a link SHALL hold the path of its target below the analysis, and each other item SHALL hold none. The page of the files of an analysis and the output part of a step SHALL give the target. A migration SHALL add the column to an existing database, and each earlier item SHALL have no target.

#### Scenario: A link in the page of the files

- **GIVEN** a step whose result `work/latest.csv` is a link to `work/results.csv`
- **WHEN** a host reads the page of the files
- **THEN** the entry of `latest.csv` has the target `runs/{runId}/{stepId}/work/results.csv`, and the entry of `results.csv` has none

#### Scenario: A database from before the column

- **GIVEN** a database with items from before the migration
- **WHEN** the migrator runs
- **THEN** each item stays as it is, with no target

## REMOVED Requirements

### Requirement: A written item records when its content changed

**Reason**: Only the evidence of a step read this time, and it now takes the versions from the registry.

**Migration**: None. The time of a listed item stays.

## ADDED Requirements

### Requirement: The purge removes the records of the pauses

`purgeAnalysis` MUST delete the records of the pauses of the runs of the analysis, in the transaction of the other rows. The records of a different analysis MUST stay. A delete of the row of a run MUST delete its records, thus a purge of an earlier release leaves none.

#### Scenario: The records of the pauses are removed

- **GIVEN** two analyses, each with a record of a pause
- **WHEN** `purgeAnalysis` completes successfully for the first analysis
- **THEN** no record of the first analysis remains, and the record of the second analysis stays

#### Scenario: A purge of an earlier release

- **GIVEN** a run with a record of a pause
- **WHEN** a purge that does not know the records deletes the row of the run
- **THEN** no record of the run remains

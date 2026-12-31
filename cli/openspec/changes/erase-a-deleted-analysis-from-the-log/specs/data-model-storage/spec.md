## ADDED Requirements

### Requirement: The deleted analyses
Migration 22 MUST add the table `deleted_analyses`, with the id and the time of each analysis that a person deleted and whose text can still be on the disk. It has no foreign key. The transaction that deletes an analysis MUST write its row. A later delete of the same id MUST give the row a later time, also when the clock goes back. A cleanup MUST remove only the rows that it read, with their time. A refused delete MUST write none. The migration MUST write one row for the analyses that an earlier CLI deleted.

#### Scenario: A refused delete
- **WHEN** the delete of an analysis is refused
- **THEN** `deleted_analyses` holds no row of that analysis

#### Scenario: The same id during a cleanup
- **WHEN** an analysis with the id of a deleted one comes back and is deleted again while a cleanup runs
- **THEN** its row stays, and the next cleanup removes its text

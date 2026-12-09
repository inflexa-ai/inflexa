## ADDED Requirements

### Requirement: The record removes the ledger row of each pruned derived table

After a version lands, the record removes the file of each derived table that no block of the recorded report binds. For each file that it removes, or that is already absent, the record MUST delete the session row (the owner is a thread or the analysis) of that path from the artifact ledger. A file that stays on disk MUST keep its row. A failed delete MUST go to the log, and the version MUST stay recorded.

#### Scenario: A derived table that the report does not bind

- **GIVEN** a session with the derived tables `by_group.csv` and `unused.csv`, each with a ledger row, and a report that binds only `by_group.csv`
- **WHEN** the record lands
- **THEN** the file and the ledger row of `unused.csv` are gone, and the file and the row of `by_group.csv` stay

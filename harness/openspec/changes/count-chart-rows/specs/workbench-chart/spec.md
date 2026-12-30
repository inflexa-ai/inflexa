## ADDED Requirements

### Requirement: Each count mark finds its source rows

Each mark of a chart that counts filtered rows MUST give the places of all its contributing rows in ascending order.

#### Scenario: Count mark after a filter

- **GIVEN** repeated rows for a mark and a filter that skips an earlier row
- **WHEN** the workbench reads the row list of the count mark
- **THEN** it gets the original file position of each contributing row

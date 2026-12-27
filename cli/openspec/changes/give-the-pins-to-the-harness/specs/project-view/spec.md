## ADDED Requirements

### Requirement: The CLI gives the pinned findings to the harness

The CLI MUST bind the gate `listPinnedFindings`. For a session of an analysis, it MUST give the pins of the kind `finding` of each analysis of the project, the newest first. It MUST give no pin of a file. A failed read of SQLite MUST be a failure of the gate.

#### Scenario: Pins of two analyses

- **GIVEN** a pinned finding in each of two analyses of a project, and a pinned file
- **WHEN** a turn of the first analysis asks for the pins
- **THEN** the gate gives the two findings, and not the file

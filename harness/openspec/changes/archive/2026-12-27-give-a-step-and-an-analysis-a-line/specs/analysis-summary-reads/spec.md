# analysis-summary-reads Specification

## ADDED Requirements

### Requirement: One read gives the line of each analysis of a list

The state module MUST give a read that takes a list of analysis ids and gives the line of each analysis in one SQL statement. The line of an analysis MUST be the one of its newest run that has a line. An analysis with no such run MUST have no entry. An empty list MUST send no statement.

#### Scenario: A newer run with no line

- **GIVEN** an analysis whose first run has a line, and whose second run has none
- **WHEN** a host reads the lines
- **THEN** the entry of the analysis has the line of the first run

#### Scenario: A newer line

- **GIVEN** an analysis with two runs that each have a line
- **WHEN** a host reads the lines
- **THEN** the entry has the line of the newer run

#### Scenario: An analysis with no line

- **WHEN** a host reads the lines of an analysis with no run
- **THEN** the answer has no entry for it

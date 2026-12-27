# run-synthesizer Specification

## ADDED Requirements

### Requirement: The synthesis can hold one line about the analysis

The synthesis that the run agent submits MUST take one optional line that says what the analysis is about. The harness MUST keep the line on the row of the run with the outcome of the synthesis. A line that is empty or longer than 100 characters MUST count as no line, and it MUST NOT refuse the synthesis.

#### Scenario: A synthesis with a line

- **WHEN** the run agent submits a synthesis with the line `Interferon response of treated fibroblasts`
- **THEN** the row of the run holds this line

#### Scenario: A line that is too long

- **WHEN** the run agent submits a synthesis with a line of 101 characters
- **THEN** the synthesis is accepted, and the row of the run holds no line

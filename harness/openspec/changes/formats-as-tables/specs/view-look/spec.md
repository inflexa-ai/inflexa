# Spec Delta

## ADDED Requirements

### Requirement: The agent draws named scientific tables

The agent SHALL draw a table view of GMT, BIOM 1.0 JSON, or FASTQ from the reader's typed rows, subject to the drawing budgets. The view SHALL select the first table when it has no sheet name. It SHALL page by the returned count until it has all the chart input and SHALL refuse an incomplete input or an input above the drawing budgets. A successful FASTQ chart SHALL give the additive facts field `readSample` with the reader's count and truncation flag.

#### Scenario: An UpSet plot of a GMT file
- **WHEN** the agent shows or looks at the Sets table with gene as the element and set as the group
- **THEN** it draws the intersections of the memberships from the data reader

#### Scenario: A FASTQ sample in the assistant
- **WHEN** the agent draws a FASTQ table
- **THEN** its answer gives the read sample count and whether the sample is truncated

# Spec Delta

## ADDED Requirements

### Requirement: The type of an output is a fact of its item

The registration of a step SHALL write the type of the manifest entry into the item of each file. The type gives the `fileType` of the report-model snapshot and the order of the upstream artifacts in the briefing of a step.

#### Scenario: A figure keeps its type
- **GIVEN** a step that produces an artifact with the manifest type `figure`
- **WHEN** the step registers it
- **THEN** its item has the type `figure`

## REMOVED Requirements

### Requirement: file_type column on cortex_artifacts
**Reason**: The type of an output is a fact of its item.
**Migration**: See the requirement "The type of an output is a fact of its item".

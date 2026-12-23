# Spec Delta

## ADDED Requirements

### Requirement: A data profile emits no provenance

The data-profile workflow MUST expose no provenance hook. Its outputs (the ledger row, the profile
summary, the vector index entries) are reproducible derived metadata, unregistered as artifacts and
absent from every lineage surface — an observation of them would have no consumer. A profile arm
returns to the event union only together with a consumer of it.

#### Scenario: A profile settles without observation

- **WHEN** a data profile runs to any terminal state
- **THEN** no provenance event is emitted and no provenance hook exists on its deps

## REMOVED Requirements

### Requirement: The data-profile workflow emits no provenance
**Reason**: A scenario of the profile of an analysis goes.
**Migration**: See "A data profile emits no provenance".

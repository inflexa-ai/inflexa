## ADDED Requirements

### Requirement: The registry can give the record of the reads of a step

A registry MAY have `readsOf`. It gives what the host recorded of the reads of a step: `known`, with each file of an index root that the step received, or `refused`, with one word as the reason. A file has its version, its size, the ranges when the step did not receive the whole file, and a digest `{scheme}:{hex}` with 64 to 128 lowercase hex digits when the host has one. `isEndMissing` SHALL be `true` when the last reads can be absent. The harness SHALL ask after it released the machine of the step, and only when the host has a provenance log. A failure SHALL NOT stop the step.

#### Scenario: A host with no record

- **WHEN** a registry has no `readsOf`
- **THEN** the harness takes the versions of `versionsRead`, and the log says `no-host-record`

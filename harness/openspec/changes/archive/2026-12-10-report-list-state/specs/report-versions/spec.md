## ADDED Requirements

### Requirement: A record stamps the time of the record

Each record MUST set the record time of the version to the time of the record, also when it replaces the version of the thread. A replace MUST keep the version id and the creation time of the version.

#### Scenario: A record replaces the version

- **GIVEN** a thread whose version `v-1` was recorded
- **WHEN** a second record replaces it
- **THEN** the version keeps the id `v-1` and its creation time, and its record time is the time of the second record

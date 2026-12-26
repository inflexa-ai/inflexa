## ADDED Requirements

### Requirement: A file whose version is not known has no hash to find or to show

A stored hash with the scheme `unknown` names no bytes. Each label of a lineage and of a run summary MUST show `version not known` in place of the short hash. An exact hash and a hash prefix MUST NOT match such a file. The JSON of a lineage and of a run summary MUST give the stored hash with no change.

#### Scenario: A project file that a step read at once after its upload

- **GIVEN** a step that used the file `/project/s1/counts.csv` with the hash `unknown:run-0123456789/de`
- **WHEN** lineage is asked for `run-0123456789`, for the full hash, and for the path
- **THEN** the first two references find no file by hash
- **AND** the tree of the path shows `version not known` and no hash

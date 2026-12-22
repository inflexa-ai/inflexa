## MODIFIED Requirements

### Requirement: Sets may span sibling directories

The scan SHALL cluster sibling directories whose contents agree on name template and
format census into one set rooted at their common parent, so a per-entity directory layout
is one set with the entity as a slot, not one observation per directory. Clustering SHALL
require strong agreement and a majority of siblings; a sibling that does not agree stays
outside the cluster. The agreement computation SHALL be extensible to content-schema
evidence when header readouts are available. The number of clusters that a sibling is
compared with SHALL have a fixed limit, thus the cost grows linearly with the siblings; a
sibling past the limit that joins no cluster SHALL stay on its own.

#### Scenario: Per-entity directories form one set

- **GIVEN** dozens of sibling directories, one per sample, each holding the same file layout
- **WHEN** the scan runs
- **THEN** it SHALL report one set rooted at the parent with a sample slot
- **AND** SHALL NOT report one observation per directory

#### Scenario: A disagreeing sibling stays out

- **GIVEN** sibling directories that agree except one holding unrelated content
- **WHEN** the scan runs
- **THEN** the agreeing siblings SHALL form the set and the outlier SHALL be reported separately

#### Scenario: Thousands of unlike siblings

- **GIVEN** a directory with more unlike subdirectories than the limit
- **WHEN** the scan runs
- **THEN** it SHALL keep each subdirectory past the limit on its own, and SHALL still form the set of the siblings that agree

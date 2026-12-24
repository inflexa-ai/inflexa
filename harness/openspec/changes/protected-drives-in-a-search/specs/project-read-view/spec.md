## ADDED Requirements

### Requirement: The view says which index roots are protected
Each index root of the view MUST hold the boolean `protected`. The harness MUST refuse a view with an index root that has no value.

#### Scenario: A host forgets the value

- **WHEN** the port gives an index root with no `protected`
- **THEN** the read fails as a failure of the port, and no search gives a hit

### Requirement: The view says if the outputs of an analysis are protected
The view MUST hold the boolean `outputsProtected` for the own analysis, and one for each sibling. A host gives `true` when it cannot say that no output of the analysis is on a protected drive, also when the output place is `null`. The harness MUST refuse a view with no value.

#### Scenario: A host forgets the outputs of an analysis

- **WHEN** the port gives a view or a sibling with no `outputsProtected`
- **THEN** the read fails as a failure of the port

#### Scenario: A session with no own analysis

- **WHEN** the harness resolves the view of a project or of an index root
- **THEN** the view has `outputsProtected` with the value `false`, and each sibling keeps its own value

### Requirement: The harness refuses a view that contradicts itself
The harness MUST refuse a view with two entries for one index root that disagree on `protected`, or two entries for one analysis that disagree on `outputsProtected` or on the output place.

#### Scenario: Two entries for one index root

- **WHEN** the port gives one index root as open and as protected
- **THEN** the read fails as a failure of the port

#### Scenario: Two entries for one analysis with different output places

- **WHEN** the port gives one analysis two times, with an output place in an open index root and with one in a protected index root
- **THEN** the read fails as a failure of the port

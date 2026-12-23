# Spec Delta

## ADDED Requirements

### Requirement: The view gives the output place of each analysis

The view SHALL give, for the own analysis and for each sibling, the place where the host stores its outputs: an index root and a folder in it, or `null` when no index root holds them. The folder SHALL be a relative path with no empty, `.`, or `..` segment, or `""` for the root of the index root. The harness SHALL refuse a view with a place that breaks this rule or that is absent. A place whose index root the view does not hold SHALL change nothing.

#### Scenario: A host that stores no output in a drive
- **WHEN** a local host gives a view with `output: null` for each analysis
- **THEN** the harness accepts the view, and a search compares no paths

#### Scenario: A place with a traversal
- **WHEN** a host gives the folder `../x`
- **THEN** the harness refuses the view whole

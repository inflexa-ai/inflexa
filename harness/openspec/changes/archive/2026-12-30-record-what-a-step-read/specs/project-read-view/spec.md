## ADDED Requirements

### Requirement: An ask can name output folders

An ask MAY name folders of the index roots. The embedder SHALL then name, as siblings, each analysis of the project whose outputs are in one of these folders, and give the output folder of the own analysis as in each view. An embedder that keeps outputs in an index root and has a provenance log SHALL answer. Only the embedder can prove that such an analysis is of the project. The harness SHALL use only the analyses whose output folder it asked for.

#### Scenario: A folder of an analysis outside the list

- **WHEN** the harness asks for the folder of an analysis that the list does not name
- **THEN** the view names that analysis with its output folder

## MODIFIED Requirements

### Requirement: The harness refuses a view past its bounds

The harness SHALL refuse, as a failure of the port, a view whose list holds more than 50 siblings plus the count of the ask, and an ask of more than 50 ids and output folders together.

#### Scenario: One sibling past the bound

- **WHEN** the host gives a view with 51 siblings, and the session asked for none
- **THEN** the view fails as `invalid`, and the reason names the count
- **AND** the same view is correct when the ask names one analysis

#### Scenario: An ask past the bound

- **WHEN** a session asks for 51 analyses
- **THEN** the view fails as `invalid`

#### Scenario: An ask of ids and folders past the bound

- **WHEN** a session asks for 26 analyses and 25 output folders
- **THEN** the view fails as `invalid`

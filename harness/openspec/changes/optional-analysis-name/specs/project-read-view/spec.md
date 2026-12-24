## MODIFIED Requirements

### Requirement: An output of another analysis carries a marker

Each tool result that names a path under a sibling root (a read, a listing, a grep hit, and a stat), and each entry of a file reference part with such a path, SHALL carry `fromAnalysis: { analysisId, name }`, with the name cleaned the same as in the project map. The shown result of `workspace_search`, `list_files`, and `file_stat` (see the tool-call-values spec) SHALL carry the id only, also when it is cut. The model SHALL read the marker with the name. A path under the own tree or under `/project` SHALL carry none. A sibling tree SHALL never be editable.

#### Scenario: A read of another analysis is marked

- **GIVEN** a sibling `B` named `Cohort B` of analysis `A`
- **WHEN** the conversation agent of `A` reads `/B/runs/r1/de/work/output/de.csv`
- **THEN** the result carries `fromAnalysis: { analysisId: "B", name: "Cohort B" }`

#### Scenario: A file reference of another analysis is marked for the host

- **WHEN** the conversation agent of `A` shows `/B/reports/r1/report.html` to the person
- **THEN** the entry of the file reference part carries the `fromAnalysis` of `B`

#### Scenario: An own file carries no marker

- **WHEN** the conversation agent of `A` reads `/A/runs/r2/qc/work/output/qc.csv`
- **THEN** the result carries no `fromAnalysis`

#### Scenario: The shown result of a search has the id only

- **GIVEN** a search with a hit of the analysis `B` with the name `Cohort B`
- **WHEN** the call ends
- **THEN** the model reads `fromAnalysis: { analysisId: "B", name: "Cohort B" }`
- **AND** the shown result carries `fromAnalysis: { analysisId: "B" }`, and it does not hold the text `Cohort B` of the marker

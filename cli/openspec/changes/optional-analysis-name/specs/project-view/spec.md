## MODIFIED Requirements

### Requirement: An output of another analysis shows apart

The TUI MUST show the name of the producing analysis beside each file reference that carries `fromAnalysis`. The name is optional: with no name, the TUI MUST show "from another analysis". It MUST resolve and open that file in the open analysis, through its path `/{analysisId}/{path}`, thus ReadAccess of the open analysis decides each open with the current project. A file of the own analysis and a project file MUST show no such mark. The API MUST pass `fromAnalysis` to each client with no change, thus Flamme can do the same.

#### Scenario: A sibling output in a reply

- **GIVEN** a reply that names a file of analysis `qc` of the same project
- **WHEN** the TUI renders the reply
- **THEN** the file shows "from qc", and its open shows the file of `qc`

#### Scenario: A sibling output after its analysis left the project

- **GIVEN** a reply that names a file of analysis `qc`, and `qc` then moved to another project
- **WHEN** the person opens the file from that reply
- **THEN** the open is refused as out of scope, and no file of `qc` opens

#### Scenario: A sibling output with no name

- **GIVEN** a reply that names a file whose `fromAnalysis` has only the id `a2`
- **WHEN** the TUI renders the reply
- **THEN** the file shows "from another analysis", and its open resolves the path in `a2`

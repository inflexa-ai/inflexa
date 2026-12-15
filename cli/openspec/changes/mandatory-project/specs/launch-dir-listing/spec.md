## MODIFIED Requirements

### Requirement: List candidate input files in the analysis's launch folder

The system SHALL provide a read-only conversation-agent tool, injected by the CLI into the harness through the existing `hostTools` option (alongside `run_inflexa`), that enumerates candidate input files under the analysis's resolved anchor/launch folder — the directory the user launched `inflexa` in. For each file it SHALL return the path relative to the anchor and the file size. It SHALL reuse the noise-directory exclusions of the walk of a folder source (`project-sources`), so `.git`, `.inflexa`, `node_modules`, `__pycache__`, and the other ignored names are never enumerated. The tool SHALL be read-only: it SHALL create, modify, or delete nothing and SHALL attach no source. The walk and the size reads SHALL run off the event loop, with a fixed count of reads in flight, so a large or hung launch folder neither stops the other requests of the local server nor fills its thread pool.

The tool SHALL indicate, per returned file, whether it is already in a source of the project of the analysis (the file is a file source, or it is under a folder source, by real path), so the agent can distinguish files that still need attaching through `manage_sources` from files already in a source and avoid re-offering them.

#### Scenario: Lists data files under the anchor folder

- **WHEN** the agent invokes the tool for an analysis anchored at a folder containing data files
- **THEN** the tool returns those files with their anchor-relative paths and sizes

#### Scenario: Noise directories are never enumerated

- **GIVEN** an anchor folder containing `.git/`, `.inflexa/`, and `node_modules/` alongside data files
- **WHEN** the tool runs
- **THEN** only the data files are returned and none of the ignored directories are enumerated

#### Scenario: Unstaged files are surfaced and marked

- **GIVEN** an anchor folder holding a file that is in no source of the project and another that is in a folder source of the project
- **WHEN** the tool runs
- **THEN** both files are returned
- **AND** each is marked with whether it is already in a source of the project

#### Scenario: The tool mutates nothing

- **WHEN** the tool runs for any analysis
- **THEN** no file is created, modified, or deleted and no `sources` or `project_sources` row is written

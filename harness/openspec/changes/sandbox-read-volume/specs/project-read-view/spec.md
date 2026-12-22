## MODIFIED Requirements

### Requirement: The project files are readable at /project

The harness SHALL make the staged files of each source of the view readable at `/project/{indexRootId}/{path in source}` in each frame: in each sandbox as one read-only mount for each source, and on the host through the read tools. `/project/...` SHALL be a canonical, frame-independent path, the same as `/{resourceId}/...`. A sandbox SHALL mount a source only when its directory of staged files exists. When a volume of the host gives the read-only trees of a sandbox (see the sandbox-read-volume spec), the host SHALL give the mounts of the sources and of the siblings, and the harness SHALL add none. The read tools SHALL give an index root of the view with no file as an empty folder.

#### Scenario: An index root that is not staged yet is absent

- **GIVEN** a view that names the index root `src3`, whose directory of staged files does not exist yet
- **WHEN** the harness creates a sandbox
- **THEN** the sandbox has no mount at `/project/src3`, and a read tool gives `not_found` for `/project/src3/x.csv`

#### Scenario: A script and a read tool name the same byte

- **GIVEN** a staged file `raw/a.fastq` of the index root `src1`
- **WHEN** a script opens `/project/src1/raw/a.fastq`, and the conversation agent reads the same path with `read_file`
- **THEN** both read the same bytes

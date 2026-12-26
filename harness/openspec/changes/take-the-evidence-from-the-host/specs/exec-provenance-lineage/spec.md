## MODIFIED Requirements

### Requirement: The view of the start of the step decides each read beyond the own tree

Each step SHALL resolve its read view once at its start and record it. The reconcile SHALL decide each read beyond the own tree by that view. A project read of a source outside the view, and a read of an analysis that the view does not list or does not hold, SHALL lose their edge.

#### Scenario: The reconcile decides by the view of the start

- **GIVEN** a step of `A` that read three files of `B` and one file of a source `s1`, under a view that holds `B` and `s1` at the start of the step
- **WHEN** the step reconciles its provenance
- **THEN** each read keeps its edge

#### Scenario: A read of an unlisted analysis loses its edge

- **GIVEN** a step of `A` whose start view lists only `B`, and a recorded read of `/D/runs/r1/qc/work/output/qc.csv`
- **WHEN** the step reconciles its provenance
- **THEN** the step records no input edge for that path, and a warning names the path

### Requirement: Only a read of the whole file carries a hash

A read of the whole file MUST carry the SHA-256 of the bytes that the tool read, and the tool MUST NOT read the file again for the hash. A read of a part (a line window, or a read that the byte cap truncated) MUST carry no hash, because the kernel keys an input entity on the path and the hash. The reconcile then gives the hash. A read of a file of the project MUST carry `version:` with the version that the tool read, also for a part, because that version can be newer than the one that the sandbox saw.

#### Scenario: A window read leaves the hash to the reconcile

- **GIVEN** a step with `dependsOn: ["qc"]`
- **WHEN** the agent reads `runs/{runId}/qc/output/qc.csv` with `headLines`
- **THEN** the collector tracks an `artifact` input for `qc` with an empty hash


#### Scenario: A window read of a file of the project

- **WHEN** the agent reads the first lines of `/project/ir1/a.csv`, whose version is `v2`
- **THEN** the collector tracks the input with the hash `version:v2`

## REMOVED Requirements

### Requirement: The start of a step and the staging time share one clock

**Reason**: No staging time takes part in the evidence.

**Migration**: A host answers `versionsRead` and `resultsOf` of its registry.

### Requirement: A project read names the version of its item

**Reason**: The registry gives the version of each file (artifact-manifest spec).

**Migration**: A host answers `versionsRead` and `resultsOf` of its registry.

### Requirement: A stored file of a sibling needs an item from before the start

**Reason**: The registry gives the version of each file (artifact-manifest spec).

**Migration**: A host answers `versionsRead` and `resultsOf` of its registry.

### Requirement: A read of another analysis is hashed from its root

**Reason**: The registry gives the version of each file (artifact-manifest spec).

**Migration**: A host answers `versionsRead` and `resultsOf` of its registry.

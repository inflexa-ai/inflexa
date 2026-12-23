# Spec Delta

## ADDED Requirements

### Requirement: A project read names the version of its item

The reconcile of a step SHALL give a read under `/project` the identity `version:` with the version of its item, and the size of the item, and SHALL read no byte of the file. A read of a file whose version now is that of its row in the download ledger SHALL take that version, the size of the row, and the source of the row, also for a member of a dataset. Each other read of a member of a dataset SHALL take the version of the dataset. A file in the folder of a 10x dataset or of a DICOM series that is no member of it SHALL take no version of the dataset. It SHALL read the items in pages of at most 1000 paths. A read of an index file, for example `s.bam.bai`, SHALL take the version of the dataset of its data file. It SHALL drop the edge and log it when the path has no item, when the item changed at or after the start of the step, on the clock of the database, when the host gives another version for the file now, or when the host gives no listing. The reconcile SHALL NOT ask the host for the version of a member of a dataset that no download gave, because the version of a dataset needs a listing of all its members. A download during the step SHALL keep its edge while its version is that of the ledger.

#### Scenario: A large project file is not hashed
- **GIVEN** a step that read `/project/src1/raw/a.fastq`, a file of 10 GB with the version `v7`
- **WHEN** the step reconciles its provenance
- **THEN** the edge has the identity `version:v7`, and the reconcile reads no byte of the file

#### Scenario: A chunk of a store
- **GIVEN** a step that read `/project/src1/cells/c/0/0` of the dataset `cells`
- **THEN** the edge of that path names the version of `cells`

#### Scenario: Another file in the folder of a dataset
- **GIVEN** a 10x dataset `tenx`, and a file `tenx/late.csv` that came after the last sync
- **WHEN** a step that read the file reconciles its provenance
- **THEN** the step records no edge for that path, and a warning names the path

#### Scenario: A downloaded member of a dataset
- **GIVEN** a downloaded file `tenx/matrix.mtx` with the version `v1`, and a sync that recorded `tenx` as one dataset
- **WHEN** a step reads the file
- **THEN** the edge names `version:v1`, thus the lineage reaches the download

#### Scenario: A file that changed during the step
- **GIVEN** a trigger that wrote a new version of an item after the start of the step
- **THEN** the step records no edge for that path, and a warning names the path

#### Scenario: A file that changed with no trigger
- **GIVEN** the item `a.csv` with the version `v1` from before the step, and a change of the file to `v2` that no trigger followed
- **WHEN** a step that read the file reconciles its provenance
- **THEN** the step records no edge for that path, and a warning names the path

#### Scenario: A file with no item
- **GIVEN** a step that read a path under `/project` that has no item
- **THEN** the step records no edge for that path, and a warning names the path

### Requirement: The view of the start of the step decides each read beyond the own tree

Each step SHALL resolve its read view once at its start and record it. The reconcile SHALL decide each read beyond the own tree by that view. It SHALL ask the read access one time for the versions of the project files now, thus it makes at most one call of the view port. A project read of a source outside the view, and a read of an analysis that the view does not list or does not hold, SHALL lose their edge.

#### Scenario: The reconcile decides by the view of the start

- **GIVEN** a step of `A` that read three files of `B` and one file of a source `s1`, under a view that holds `B` and `s1` at the start of the step
- **WHEN** the step reconciles its provenance
- **THEN** each read keeps its edge, and the reconcile makes one call of the view port

#### Scenario: A read of an unlisted analysis loses its edge

- **GIVEN** a step of `A` whose start view lists only `B`, and a recorded read of `/D/runs/r1/qc/work/output/qc.csv`
- **WHEN** the step reconciles its provenance
- **THEN** the step records no input edge for that path, and a warning names the path

## REMOVED Requirements

### Requirement: A project read takes the hash of its staging record
**Reason**: No staging record exists.
**Migration**: See the requirement "A project read names the version of its item".

### Requirement: The reconcile decides each read beyond the own tree by the view of the start of the step
**Reason**: The item record changes what it states.
**Migration**: See the requirement "The view of the start of the step decides each read beyond the own tree".

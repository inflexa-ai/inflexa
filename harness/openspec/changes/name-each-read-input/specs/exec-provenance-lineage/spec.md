## REMOVED Requirements

### Requirement: A sibling read is hashed from the sibling root

**Reason**: a file that changed after the start of the step keeps its edge now.
**Migration**: the requirement "A read of another analysis is hashed from its root".

## ADDED Requirements

### Requirement: A read of another analysis is hashed from its root

The reconcile SHALL open a file of another analysis below the root of that analysis, by the confinement of the read surface and without a block. It SHALL hash the file, and then read the change time of the same descriptor. When that time is at or after the recorded start, the hash SHALL be `unknown:{runId}/{stepId}`. A path that is no regular file SHALL lose its edge with a warning. A file that is not on the disk SHALL be found through the port of the host. The step SHALL NOT fail.

#### Scenario: A sibling file that a later run removed

- **GIVEN** a step of `A` that read `/B/runs/r1/de/work/output/de.csv`
- **WHEN** the file is gone at the reconcile of the step, on the disk and in the storage of the host
- **THEN** the step completes without that input edge, and a warning names the path

#### Scenario: A sibling file that changed during the step

- **GIVEN** a step of `A` that read `/B/conversation-sessions/t1/table.csv`, and a chat of `B` that wrote that file again after the step started
- **WHEN** the step reconciles its provenance
- **THEN** the input has the hash `unknown:{runId}/{stepId}`, and a warning names the path

#### Scenario: A modification time that a script set back does not hide a change

- **GIVEN** a sibling file that a chat of `B` wrote after the step of `A` started, and then set to an earlier modification time
- **WHEN** the step of `A` reconciles its provenance
- **THEN** the input has the hash `unknown:{runId}/{stepId}`, because the change time is after the recorded start

#### Scenario: A change during the hash

- **GIVEN** a sibling file that a chat of `B` writes again while the reconcile of a step of `A` hashes it
- **WHEN** the reconcile reads the change time of the descriptor after the hash
- **THEN** the change time is after the recorded start, and the input has the hash `unknown:{runId}/{stepId}`

#### Scenario: A named pipe in a sibling does not block the reconcile

- **GIVEN** a step of `A` that read a path of `B` where a script of `B` later made a named pipe
- **WHEN** the step of `A` reconciles its provenance
- **THEN** the reconcile does not wait, and the step records no input edge for that path

## MODIFIED Requirements

### Requirement: The start of a step and the staging time share one clock

The step SHALL take its start time from the clock of the database that writes the staging time, in the ISO shape of its other start times, and the reconcile SHALL compare the two times in the database.

#### Scenario: A host clock ahead of the database

- **GIVEN** a host clock that runs ahead of the database clock, and a file staged again after the step started
- **WHEN** the step reconciles a read of that file
- **THEN** the input has the hash `unknown:{runId}/{stepId}`, because both times come from the database clock

### Requirement: The analysis trees of a project share one clock

The embedder SHALL keep the workspace roots of the analyses of one project on one file system, thus the change time of a sibling file and the recorded start of a step come from one clock.

#### Scenario: A sibling change after the start is seen on one clock

- **GIVEN** analyses `A` and `B` of one project, and a chat of `B` that writes a file after a step of `A` started
- **WHEN** the step of `A` reconciles a read of that file
- **THEN** the change time of the file is after the recorded start, and the input has the hash `unknown:{runId}/{stepId}`

### Requirement: A project read names the version of its item

The reconcile of a step SHALL give a read under `/project` the identity `version:` with the version of its item, and the size of the item, and SHALL read no byte of the file. A read of a file whose version now is that of its row in the download ledger SHALL take that version, the size of the row, and the source of the row, also for a member of a dataset. Each other read of a member of a dataset SHALL take the version of the dataset. A file in the folder of a 10x dataset or of a DICOM series that is no member of it SHALL take no version of the dataset. It SHALL read the items in pages of at most 1000 paths. A read of an index file, for example `s.bam.bai`, SHALL take the version of the dataset of its data file. When the item changed at or after the start of the step, on the clock of the database, when the host gives another version for the file now, or when the host gives no listing, the hash SHALL be `unknown:{runId}/{stepId}`. The requirements of `artifact-manifest` give the rule for a path with no item. The reconcile SHALL NOT ask the host for the version of a member of a dataset that no download gave, because the version of a dataset needs a listing of all its members. A download during the step SHALL keep its edge while its version is that of the ledger.

#### Scenario: A large project file is not hashed
- **GIVEN** a step that read `/project/src1/raw/a.fastq`, a file of 10 GB with the version `v7`
- **WHEN** the step reconciles its provenance
- **THEN** the edge has the identity `version:v7`, and the reconcile reads no byte of the file

#### Scenario: A chunk of a store
- **GIVEN** a step that read `/project/src1/cells/c/0/0` of the dataset `cells`
- **THEN** the edge of that path names the version of `cells`

#### Scenario: Another file in the folder of a dataset
- **GIVEN** a 10x dataset `tenx`, and a file `tenx/late.csv` that came after the last sync and before the start of the step
- **WHEN** a step that read the file reconciles its provenance
- **THEN** the edge has the version of the host for `tenx/late.csv`, and not the version of `tenx`

#### Scenario: A downloaded member of a dataset
- **GIVEN** a downloaded file `tenx/matrix.mtx` with the version `v1`, and a sync that recorded `tenx` as one dataset
- **WHEN** a step reads the file
- **THEN** the edge names `version:v1`, thus the lineage reaches the download

#### Scenario: A file that changed during the step
- **GIVEN** a trigger that wrote a new version of an item after the start of the step
- **THEN** the input has the hash `unknown:{runId}/{stepId}`, and a warning names the path

#### Scenario: A member of a dataset that changed during the step
- **GIVEN** a read of `/project/src1/cells/c/0/0`, and a trigger that wrote a new version of the dataset `cells` after the start of the step
- **THEN** the input has the hash `unknown:{runId}/{stepId}`, and the reconcile asks the host for no member

#### Scenario: A file that changed with no trigger
- **GIVEN** the item `a.csv` with the version `v1` from before the step, and a change of the file to `v2` that no trigger followed
- **WHEN** a step that read the file reconciles its provenance
- **THEN** the input has the hash `unknown:{runId}/{stepId}`, and a warning names the path

#### Scenario: A file with no item
- **GIVEN** a step that read a path under `/project` that has no item, and a file that came there before the start of the step
- **THEN** the edge has the version of the host for that file

### Requirement: A stored file of a sibling needs an item from before the start

When only the storage of the host holds a file of a sibling, the reconcile SHALL name its bytes only when an item of the sibling from before the start of the step stands for the file: its own item, with the size of the stored file, or the item of its dataset. The hash SHALL be that of its own item, or of the bytes when no item holds one. Each other file SHALL have the hash `unknown:{runId}/{stepId}`. The change time of a stored copy SHALL NOT count, because it is the time of the upload.

#### Scenario: An output of a sibling whose folder left the disk

- **GIVEN** a step of `A` that read `/B/runs/r1/de/work/output/de.csv`, which only the storage of the host holds
- **WHEN** the step reconciles its provenance
- **THEN** the input has the hash and the size of the item of that file

#### Scenario: A sibling output that a step registered during the read

- **GIVEN** a file of `B` that only the storage holds, whose item changed after the step of `A` started
- **WHEN** the step of `A` reconciles its provenance
- **THEN** the input has the hash `unknown:{runId}/{stepId}`, and a warning names the path

#### Scenario: A stored file of a sibling with no item

- **GIVEN** a file of `B` that only the storage holds, and no item of `B` that stands for it
- **WHEN** the step of `A` reconciles its provenance
- **THEN** the input has the hash `unknown:{runId}/{stepId}`, and a warning names the path

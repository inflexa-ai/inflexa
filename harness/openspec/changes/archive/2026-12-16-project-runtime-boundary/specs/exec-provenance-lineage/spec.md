# Spec Delta

## MODIFIED Requirements

### Requirement: Sandbox provenance capture is scoped to the analysis resource mount

`buildMountPlan` SHALL set the container's `PROVENANCE_WATCH_DIRS` to the
analysis resource mount root (`/{resourceId}`), covering both the read-only
`data/` tree and the `runs/` tree, rather than the sandbox-server's `/data`
default. The Go sandbox-server SHALL derive the in-container layer prefixes
(`PROVENANCE_DATA_PREFIXES`) from that watch configuration. Reads and writes
outside the resource mount (system libraries, `/mnt/libs`, interpreter internals)
SHALL fall outside the prefixes and SHALL NOT appear in the frame.

When the sandbox mounts the project read view, `PROVENANCE_WATCH_DIRS` SHALL also
name `/project` and each mounted sibling root `/{siblingId}`, thus a read under
them appears in the frame. A write can occur only under the own resource mount,
because each other watched root is read-only.

#### Scenario: Input read under the resource mount is captured

- **GIVEN** an analysis mounted at `/{resourceId}` and a sandbox created for one of its steps
- **WHEN** a script reads `/{resourceId}/data/inputs/Lab/counts.csv`
- **THEN** the exec frame's `reads` includes that path

#### Scenario: Library read is not captured

- **GIVEN** the same sandbox
- **WHEN** a script imports a package from `/mnt/libs`
- **THEN** the exec frame's `reads` does NOT include any `/mnt/libs` path

#### Scenario: A project read is captured

- **GIVEN** a sandbox with the project mounted at `/project`
- **WHEN** a script reads `/project/src1/raw/a.fastq`
- **THEN** the exec frame's `reads` includes that path

#### Scenario: A sibling read is captured

- **GIVEN** a sandbox of analysis `A` with the sibling `B` mounted
- **WHEN** a script reads `/B/runs/r1/de/work/output/de.csv`
- **THEN** the exec frame's `reads` includes that path

## ADDED Requirements

### Requirement: A project read takes the hash of its staging record

The reconcile of a step SHALL take the hash and the size of a read under `/project` from the staging record of that path, and SHALL NOT read the file again. It SHALL read the records of a step by their key, in pages of at most 1000 paths. It SHALL drop that input edge and log it when the path has no record, when the record has no hash, or when the record was staged at or after the start of the step.

#### Scenario: A large project file is not hashed again

- **GIVEN** a step that read `/project/src1/raw/a.fastq`, a file of 10 GB
- **WHEN** the step reconciles its provenance
- **THEN** the input edge carries the SHA-256 of the staging record, and the reconcile reads no byte of the file

#### Scenario: A file staged again during the step

- **GIVEN** a step that started before the embedder replaced `/project/src1/raw/a.fastq`
- **WHEN** the step reconciles its provenance
- **THEN** the step records no input edge for that path, and a warning names the path

#### Scenario: A file whose staging is in flight

- **GIVEN** a record whose hash the embedder cleared before a rename
- **WHEN** a step reconciles a read of that path
- **THEN** the step records no input edge for that path, and a warning names the path

#### Scenario: A file with no record

- **GIVEN** a step that read a path under `/project` that has no staging record
- **WHEN** the step reconciles its provenance
- **THEN** the step records no input edge for that path, and a warning names the path

### Requirement: The start of a step and the staging time share one clock

The step SHALL take its start time from the clock of the database that writes the staging time, in the ISO shape of its other start times, and the reconcile SHALL compare the two times in the database.

#### Scenario: A host clock ahead of the database

- **GIVEN** a host clock that runs ahead of the database clock, and a file staged again after the step started
- **WHEN** the step reconciles a read of that file
- **THEN** the step records no input edge for that path, because both times come from the database clock

### Requirement: The start of a step is recorded on the clock of the file system of the analysis trees

At the start of each step, the host SHALL read the clock of the file system of the analysis trees through the change time of a probe file, and SHALL record that time with the start of the step, where no agent can change it. The host SHALL make the probe with a random name directly in the private directory of the harness in the own tree, never in the records directory of a machine, with an exclusive create that follows no symlink, and SHALL remove it after the read.

#### Scenario: An agent cannot move the recorded start

- **GIVEN** a step whose start the host recorded
- **WHEN** an agent of the analysis writes each file that it can write
- **THEN** the recorded start of the step stays the same

### Requirement: The reconcile decides each read beyond the own tree by the view of the start of the step

Each step SHALL resolve its read view once at its start and record it. The reconcile SHALL decide each read beyond the own tree by that view, with no call of the view port. A project read of a source outside the view, and a read of an analysis that the view does not list or does not hold, SHALL lose their edge.

#### Scenario: The reconcile asks the port for no view

- **GIVEN** a step of `A` that read three files of `B` and one file of a source `s1`, under a view that holds `B` and `s1` at the start of the step
- **WHEN** the step reconciles its provenance
- **THEN** each read keeps its edge, and the reconcile makes no call of the view port

#### Scenario: A read of an unlisted analysis loses its edge

- **GIVEN** a step of `A` whose start view has the readable set `all` and lists only `B`, and a recorded read of `/D/runs/r1/qc/work/output/qc.csv`
- **WHEN** the step reconciles its provenance
- **THEN** the step records no input edge for that path, and a warning names the path

### Requirement: A sibling read is hashed from the sibling root

The reconcile of a step SHALL open a file under a sibling root by the confinement of the read surface, without a block, drop the edge unless the file is a regular file, hash it from the descriptor, and then read the change time of the same descriptor. When that change time is at or after the recorded start, or the file is gone, the reconcile SHALL drop that input edge and log it, because no hash then names the bytes that the step read. The step SHALL NOT fail.

#### Scenario: A sibling file that a later run removed

- **GIVEN** a step of `A` that read `/B/runs/r1/de/work/output/de.csv`
- **WHEN** the file is gone at the reconcile of the step
- **THEN** the step completes without that input edge, and a warning names the path

#### Scenario: A sibling file that changed during the step

- **GIVEN** a step of `A` that read `/B/conversation-sessions/t1/table.csv`, and a chat of `B` that wrote that file again after the step started
- **WHEN** the step reconciles its provenance
- **THEN** the step records no input edge for that path, and a warning names the path

#### Scenario: A modification time that a script set back does not hide a change

- **GIVEN** a sibling file that a chat of `B` wrote after the step of `A` started, and then set to an earlier modification time
- **WHEN** the step of `A` reconciles its provenance
- **THEN** the step records no input edge for that path, because the change time is after the recorded start

#### Scenario: A change during the hash drops the edge

- **GIVEN** a sibling file that a chat of `B` writes again while the reconcile of a step of `A` hashes it
- **WHEN** the reconcile reads the change time of the descriptor after the hash
- **THEN** the change time is after the recorded start, and the step records no input edge for that path

#### Scenario: A named pipe in a sibling does not block the reconcile

- **GIVEN** a step of `A` that read a path of `B` where a script of `B` later made a named pipe
- **WHEN** the step of `A` reconciles its provenance
- **THEN** the reconcile does not wait, and the step records no input edge for that path

### Requirement: The analysis trees of a project share one clock

The embedder SHALL keep the workspace roots of the analyses of one project on one file system, thus the change time of a sibling file and the recorded start of a step come from one clock.

#### Scenario: A sibling change after the start is seen on one clock

- **GIVEN** analyses `A` and `B` of one project, and a chat of `B` that writes a file after a step of `A` started
- **WHEN** the step of `A` reconciles a read of that file
- **THEN** the change time of the file is after the recorded start, and the step records no input edge for that path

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
because each other watched root is read-only. When a volume of the host gives the
read-only trees (see the sandbox-read-volume spec), `PROVENANCE_WATCH_DIRS` SHALL
name the top-level directory of each of its mounts.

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

#### Scenario: A read from the volume of the host is captured

- **GIVEN** a sandbox whose read volume mounts `/project/ir1` and `/an-2`
- **WHEN** the harness makes the machine
- **THEN** `PROVENANCE_WATCH_DIRS` names the own tree, `/project`, and `/an-2`

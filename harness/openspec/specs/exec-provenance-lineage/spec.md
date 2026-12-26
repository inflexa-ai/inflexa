# exec-provenance-lineage Specification

## Purpose

Define how runtime-observed file lineage flows from a sandbox `execute_command`
into a step's artifact registration. Each sandbox step owns exactly one
step-scoped `ProvenanceCollector` (`src/provenance/collector.ts`); every exec
contributes a lineage record (which inputs the command read, which script ran),
and at step teardown the populated collector is handed to registration so the
injected `ArtifactRegistry` sees real input/script edges instead of empty ones.

Lineage is content-attested (see the artifact-manifest spec). The
sandbox provenance frame is path-only: it names the files a
command read and wrote but never carries their bytes, so input refs arrive with
empty hashes. `reconcileManifestWithDisk` fills those hashes from disk just
before registration — safe because a tracked input's producer has finished
writing: classification admits a same-run sibling edge only when that sibling
was a declared dependency, which the scheduler guarantees completed before this
step started, and a completed step never writes into its tree again. The
read-only mount does NOT establish this: it bounds what *this* step writes,
while every other step has its own directory mounted read-write over the same
host inodes. An input that cannot be hashed is dropped from lineage rather than
registered hashless (see the artifact-manifest spec for the reconcile rules).

This is the OSS view of the seam. The OSS build exposes the `ArtifactRegistry`
interface with `createNoopArtifactRegistry` as its local default; the live
realization is the embedder's (e.g. the cli's bus adapter feeding a signed
provenance ledger). The seam result is a flat per-path outcome and carries no
managed signing vocabulary. The structured
signing-method payload and any synthesized empty-input collector are a managed
adapter's concern and are not part of OSS core.

## Requirements

### Requirement: Each exec frame is threaded into the step-scoped collector

The sandbox-step body SHALL construct one `ProvenanceCollector` per step, seeded with the step's `stepId`,
`runId`, and `dependsOn`. The `dependsOn` seeding is load-bearing, not informational: classification admits
a same-run sibling edge only on declaration, so a collector seeded without it refuses every same-run read
including legitimate declared dependencies.

`dependsOn` SHALL reach the step body through its durable workflow input. The field SHALL be optional, and
its absence SHALL be treated as an empty declaration list — a workflow recovered under an input shape that
predates the field under-captures every same-run cross-step edge, declared dependencies included, rather
than admitting unstable ones.

The parent SHALL project the field from its keyed plan snapshot (`planStepById`) when building each child's
input, and SHALL throw when the step is absent from it rather than defaulting to an empty list. An empty
list is indistinguishable from a step that genuinely declared nothing, so a silent default would delete
every same-run edge the step was entitled to while leaving no record that it did.

Each `execute_command` call SHALL carry the argv, the exit code, the duration, and the `provenance` frame
of its exec as its call record (see the harness-tools spec). The call record SHALL also carry the
`scriptPath` of the exec: the first script token of the argv, resolved against the cwd of the exec, and
relative to the analysis root. A one-element argv is a shell line, thus its words are the tokens. A script
outside the analysis mount, or an argv with no script token, gives no `scriptPath`. The collector SHALL
record that path as it is, and SHALL NOT infer a script from the argv. A relative argv token names no file
without the cwd of the exec, thus a consumer that reads a recorded token can only guess the location. The `foldCallRecord` of the tool SHALL feed
the frame into the collector through `feedExecFrame` (`src/provenance/exec-frame.ts`). The loop runs the
fold after the round, in call order, on the first run and on each replay. Thus a recovered step rebuilds
its collector from the cached records. A failure of the fold SHALL NOT fail the exec.
`feedExecFrame` SHALL strip the `/{resourceId}/` mount prefix from each frame path — collapsing separators
doubled at the boundary so an in-mount name lands on its canonical relative form — classify every read via
`classifyReadPath(relativePath, stepId, runId, dependsOn)`, call `trackInputAccess` for each read that
classification admits, and call `recordCommandExecution` once per exec with that exec's own admitted reads
scoped to its outputs and with the `scriptPath` of the call record. A read that classification refuses SHALL be dropped and SHALL NOT be tracked. The
refusal SHALL be logged once per distinct path per step: a refusal reports one fact — a lineage edge that
will not exist — and that fact does not change when the same file is read again, while reads dedup within a
frame but not across the many execs a step issues, so an undeduped narration is a steady stream that trains
a reader to filter away the signal. A frame path that does not lie under the mount SHALL ride onto its `InputRef` verbatim, never with
the mount root prepended: reconcile drops both a foreign path and a missing in-tree one, but only the
verbatim name says which of the two happened, and the drop record is the only account a reader gets of a
hook-filter leak. Read hashes SHALL be left unset at track time and filled from disk by
`reconcileManifestWithDisk` before registration. When the frame is absent or `disabled`, `feedExecFrame`
SHALL record the command with no inputs and no writes rather than throw. A `disabled` frame SHALL
additionally be logged: it means the sandbox tracker never started, so the record is empty rather than
complete, and nothing downstream distinguishes the two. Left unlogged, a total capture failure is
indistinguishable from a command that touched no files.

#### Scenario: Command reading an input and writing an output produces a lineage edge

- **GIVEN** an `execute_command` whose argv is `["python3", "scripts/tmm.py"]`, whose cwd is `/{rid}/runs/{run}/{step}/work`, and whose `ExecResult.provenance` reads `/{rid}/data/inputs/Lab/counts.csv` and writes `/{rid}/runs/{run}/{step}/work/output/tmm.csv`
- **WHEN** the tool feeds the frame via `feedExecFrame`
- **THEN** `getRecords()` contains a record for `work/output/tmm.csv` with `producer.type: "command"`, `scriptPath: "runs/{run}/{step}/work/scripts/tmm.py"`, and an input with `source: "input"` for `data/inputs/Lab/counts.csv`

#### Scenario: The script path is relative to the analysis root

- **GIVEN** an `execute_command` whose argv is `["Rscript", "../scripts/qc.R"]` and whose cwd is `/{rid}/runs/{run}/{step}/work/output`
- **WHEN** the loop folds the call record
- **THEN** the record of each output carries `scriptPath: "runs/{run}/{step}/work/scripts/qc.R"`

#### Scenario: No script gives a null script path

- **GIVEN** an `execute_command` whose argv names no script token, or names a script outside the analysis mount
- **WHEN** the loop folds the call record
- **THEN** the record of each output carries `scriptPath: null`, and the collector does not infer a script from the argv

#### Scenario: Upstream read is classified by step metadata

- **GIVEN** step `de` in run `run-002` with `dependsOn: ["qc"]` and an exec whose frame reads `/{rid}/runs/run-002/qc/output/qc.csv`
- **WHEN** the read is classified and tracked
- **THEN** the resulting `InputRef` has `source: "artifact"`, `stepId: "qc"`, `runId: "run-002"`

#### Scenario: The collector is seeded with the step's declared dependencies

- **GIVEN** a step whose durable workflow input declares `dependsOn: ["qc"]`
- **WHEN** the sandbox-step body constructs its `ProvenanceCollector`
- **THEN** the collector's `dependsOn` is `["qc"]`, and a frame read of `runs/{runId}/qc/output/qc.csv` produces an `artifact` edge

#### Scenario: A workflow input without dependsOn fails closed

- **GIVEN** a workflow recovered under an input shape that carries no `dependsOn`
- **WHEN** an exec frame reports a read of any same-run sibling's directory
- **THEN** the collector treats the declaration list as empty, the read is refused, and no edge is registered

#### Scenario: A concurrent sibling's scratch file never becomes an attestation target

- **GIVEN** step `T2S2`, whose `dependsOn` does not contain `T5S1`, and an exec frame reporting a read of `/{rid}/runs/{runId}/T5S1/output/_ct_for_r_BRAF.csv`
- **WHEN** the tool feeds the frame via `feedExecFrame`
- **THEN** no `InputRef` is tracked for that path, so `reconcileManifestWithDisk` has nothing to attest and the step's lineage never asserted an edge over a sibling that was still writing

#### Scenario: A read outside the mount keeps its own name

- **GIVEN** an exec whose frame reports a read of `/etc/passwd` — naming nothing under the mount, a path the hooks should have filtered
- **WHEN** the tool feeds the frame via `feedExecFrame`
- **THEN** the tracked `InputRef` carries `path: "/etc/passwd"` verbatim, and `reconcileManifestWithDisk` later drops it at the container-prefix bound, naming that bound rather than reporting a missing in-tree file

#### Scenario: Missing or disabled frame degrades to no inputs

- **GIVEN** an `ExecResult` whose `provenance` is absent or has `disabled: true`
- **WHEN** the tool feeds it via `feedExecFrame`
- **THEN** the command is recorded with an empty `inputs` array and no error is thrown

#### Scenario: A disabled frame is reported, not silently emptied

- **GIVEN** an `ExecResult` whose `provenance` has `disabled: true`
- **WHEN** the tool feeds it via `feedExecFrame`
- **THEN** a warning naming the command SHALL be logged, so a total capture failure is
  distinguishable from a command that genuinely touched no files

#### Scenario: A recovered step rebuilds its lineage from the call records

- **GIVEN** a step whose `execute_command` calls completed, and a workflow that recovers in a new process
- **WHEN** the loop replays the calls from the step cache
- **THEN** the sandbox runs no command again
- **AND** the fold feeds each cached frame to the new collector, in call order, and the collector holds the same command records as before

### Requirement: Post-step registration consumes runtime-derived lineage

`reconcileAndRegisterStepArtifacts` SHALL pass the step's populated
`ProvenanceCollector` to `registerStepArtifacts` so the `ArtifactRegistry.register`
input carries the real observed input/script edges. The harness SHALL NOT
register step outputs with an unconditionally empty input set, and SHALL NOT
construct a synthesized empty-input collector. Absence of observed lineage SHALL
never block registration: an output with no tracked inputs (an agent `write_file`,
or a frame-less exec) SHALL still register through the seam.

#### Scenario: Output with observed inputs registers with its lineage

- **GIVEN** a step collector holding a command record for `output/tmm.csv` with one `source: "input"` input
- **WHEN** `reconcileAndRegisterStepArtifacts` runs
- **THEN** the `ArtifactRegistry.register` input for that step carries the collector with `output/tmm.csv`'s observed input edge

#### Scenario: Output with no inputs still registers

- **GIVEN** a step that wrote `output/notes.md` via the agent `write_file` tool with no tracked input reads
- **WHEN** registration runs
- **THEN** `output/notes.md` registers successfully and registration of the step's other artifacts is unaffected

#### Scenario: No synthesized empty-input collector exists

- **WHEN** the harness builds the post-step registration deps
- **THEN** no code path constructs a collector that hard-codes empty `inputs` and `getDataInputs()` for every output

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

### Requirement: File-tool writes produce file-tool provenance records

A successful confined write through the mutate seam MUST land in the step's
`ProvenanceCollector` as a file-tool record (`recordFileToolWrite`). The record
carries the producer
`{ type: "file_tool", tool: <agent-visible tool name>, invocationId }`,
the content hash (`sha256:<hex>` computed in-process over the exact bytes
written), the byte size, and an empty input set. Agent-authored content is not
derived from input files through execution. The `invocationId` is the loop's
tool-call id. It is replay-stable, and the provenance bridge keys the
deterministic call-activity identifier on it. The record carries no
timestamp. A write that does not land
(`out_of_scope`, `out_of_prefix`, `write_failed`) MUST record nothing.

`recordFileToolWrite` MUST key the record step-relative. It strips the
`runs/{runId}/{stepId}/` prefix from the artifact path when the prefix is
present, the same as `recordCommandExecution`. Thus file-tool and command
records share one keyspace, and the bidirectional last-write-wins unlink
applies to both feeds.

#### Scenario: An agent write_file is attributed to the file tool

- **GIVEN** a sandbox step whose agent writes `notes.md` in its work directory with `write_file`
- **WHEN** the step's artifacts register
- **THEN** the registration input's collector holds a file-tool record for `work/notes.md` with producer `{ type: "file_tool", tool: "write_file", invocationId: <the tool-call id> }`, a non-empty `sha256:<hex>` hash, and `inputs: []`
- **AND** the record attributes the output to its file tool, not to a leaf/command fallback

#### Scenario: edit_file records under its own tool name

- **WHEN** the agent rewrites `scripts/de.R` with `edit_file` and the confined write succeeds
- **THEN** the collector's record for `scripts/de.R` carries `tool: "edit_file"` and the invocation id of the call

#### Scenario: A failed write records nothing

- **WHEN** a `write_file` resolves `out_of_prefix`, or its host write fails
- **THEN** the collector holds no file-tool record for that path

#### Scenario: A later command overwrite supersedes the file-tool record

- **GIVEN** the agent wrote `output/x.csv` with `write_file` and a later exec's frame observed a write to the same path
- **WHEN** registration reads the collector
- **THEN** the path resolves to the command record and the file-tool record is gone

#### Scenario: A file-tool write supersedes an earlier command record

- **GIVEN** an exec's frame observed a write to `output/x.csv` and the agent then rewrote it with `write_file`
- **WHEN** registration reads the collector
- **THEN** the path resolves to the file-tool record with `inputs: []`

#### Scenario: A file-tool write produces no exec frame

- **WHEN** the mutate seam writes the bytes with the host filesystem
- **THEN** no exec frame exists for the write, no `feedExecFrame` call occurs, and the in-process file-tool record is the sole attestation

### Requirement: The collector keeps each superseded version of a step file

A later write of a step file replaces the record of that path. When the replaced record has a known hash, the collector MUST keep it as a superseded version, in the order of the writes. A command write has no hash until the reconcile, thus the kept versions are the versions that a file tool wrote. `getSupersededRecords` MUST give the kept versions. A read of a step file by a command MUST carry the hash of the latest version that a tool wrote at that path before the command, when that version has a known hash. A read of a path with no such version MUST stay as it is.

The file-tool record of a script that `run_template` wrote MUST carry the facts of the render in its producer: the template with its version, the label, the method, the snapshot digest when the template source has releases, the settings with their sources and the lines of the script that carry them, the overrides, and the environment match. A setting that keeps the value that the plan binds, with no override, MUST have the source `plan`.

The watcher of the sandbox can report a host write that lands just before a command, inside the window of that command. Thus at the reconcile, a command record whose path holds the bytes of the latest file-tool version of that path MUST give way: the file-tool record MUST be the current record again, and it MUST leave the superseded versions. A command that changed the bytes MUST keep its record.

#### Scenario: The run of a rendered script reports the script as a write

- **GIVEN** a `run_template` call that wrote `work/tpl-x.R`, and a run of it whose frame reports `work/tpl-x.R` as a write
- **WHEN** the reconcile finds the bytes of the rendered version at `work/tpl-x.R`
- **THEN** the current record of `work/tpl-x.R` is the record of the render, with the facts of the render

#### Scenario: A rendered script that the agent edits after a run

- **GIVEN** a `run_template` call that wrote `work/tpl-x.R` and ran it, and a later `edit_file` of `work/tpl-x.R`
- **WHEN** registration reads the collector
- **THEN** `getSupersededRecords()` holds the record of the render with its hash and the facts of the render
- **AND** the read of `work/tpl-x.R` by the run carries the hash of the rendered version

#### Scenario: A read of a file with no known version

- **WHEN** a command reads a step file that no tool wrote
- **THEN** the read carries no hash from the collector

### Requirement: The workspace read tools of a step record their reads

When a sandbox step has a collector, `read_file`, `grep`, and the `read_table`, `read_pdf`, and `list_archive` script tools MUST put each file that they read into their call record, as an analysis-relative path. The `foldCallRecord` of the tool MUST track each read with `trackInputAccess`, under the mount root `/{analysisId}` of `execute_command`. Thus an exec and a read tool give one input for one file, and a replay rebuilds the same inputs.

#### Scenario: A read_file of a data file gives a data input

- **GIVEN** a step agent with a collector
- **WHEN** the agent reads the whole file `/{analysisId}/data/inputs/f1/counts.csv` with `read_file`
- **THEN** the collector tracks the input `/{analysisId}/data/inputs/f1/counts.csv` with `source: "input"` and the SHA-256 of the bytes that the tool read

#### Scenario: An exec and a read tool give one input

- **WHEN** the agent reads a file with `read_file`, and an exec frame reports a read of the same file
- **THEN** the collector tracks one input for the file

### Requirement: A workspace read is classified the same as an exec read

`classifyReadPath` MUST classify each read of a read tool. A read that classification refuses MUST NOT be tracked. The refusal MUST be logged one time for each path in the step.

#### Scenario: A read of an undeclared sibling gives no input

- **GIVEN** a step whose `dependsOn` does not hold `sibling`
- **WHEN** the agent reads `runs/{runId}/sibling/output/x.csv` with `read_file`
- **THEN** the tool returns the content, and the collector tracks no input

### Requirement: Only a read of the whole file carries a hash

A read of the whole file MUST carry the SHA-256 of the bytes that the tool read, and the tool MUST NOT read the file again for the hash. A read of a part (a line window, or a read that the byte cap truncated) MUST carry no hash, because the kernel keys an input entity on the path and the hash. `reconcileManifestWithDisk` then hashes the file from disk.

#### Scenario: A window read leaves the hash to the reconcile

- **GIVEN** a step with `dependsOn: ["qc"]`
- **WHEN** the agent reads `runs/{runId}/qc/output/qc.csv` with `headLines`
- **THEN** the collector tracks an `artifact` input for `qc` with an empty hash

### Requirement: A read tool records only the files whose content it gives

`read_file` MUST record a read that gave text to the agent, and no `binary`, `not_found`, or `out_of_scope` result. `grep` MUST record each file whose lines the result returns. `read_table`, `read_pdf`, and `list_archive` MUST record the `reads` of their call record, which `run_script` folds into the tool. `workspace_search`, `list_files`, and `file_stat` MUST record nothing, because they give no content of a file.

#### Scenario: grep records the files that its result returns

- **WHEN** the agent greps a directory where one file has a match and one file has none
- **THEN** the collector tracks only the file with the match

#### Scenario: A read_pdf in a script gives an input

- **WHEN** the agent calls `read_pdf` in a `run_script` script, and the loop folds the record of `run_script`
- **THEN** the collector tracks the PDF with the SHA-256 of its bytes

### Requirement: The start of a step and the staging time share one clock

The step SHALL take its start time from the clock of the database that writes the staging time, in the ISO shape of its other start times, and the reconcile SHALL compare the two times in the database.

#### Scenario: A host clock ahead of the database

- **GIVEN** a host clock that runs ahead of the database clock, and a file staged again after the step started
- **WHEN** the step reconciles a read of that file
- **THEN** the input has the hash `unknown:{runId}/{stepId}`, because both times come from the database clock

### Requirement: The start of a step is recorded on the clock of the file system of the analysis trees

At the start of each step, the host SHALL read the clock of the file system of the analysis trees through the change time of a probe file, and SHALL record that time with the start of the step, where no agent can change it. The host SHALL make the probe with a random name directly in the private directory of the harness in the own tree, never in the records directory of a machine, with an exclusive create that follows no symlink, and SHALL remove it after the read.

#### Scenario: An agent cannot move the recorded start

- **GIVEN** a step whose start the host recorded
- **WHEN** an agent of the analysis writes each file that it can write
- **THEN** the recorded start of the step stays the same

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

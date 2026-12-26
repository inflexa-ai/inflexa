## ADDED Requirements

### Requirement: The registry gives the results of a step

The harness SHALL take the results of a step from `resultsOf` of the registry, one time after the machine of the step is gone. An answer SHALL give each file with its path below the folder of the step and its size, a `target` for a link to a file of the same step, and the files that cannot be stored with a sentence for each.

#### Scenario: A link to a file of the step

- **GIVEN** a registry that gives `work/latest.csv` with the target `work/results.csv`
- **WHEN** the step registers its results
- **THEN** the item of `work/latest.csv` has the hash of the target, and it names the target

#### Scenario: Only files that cannot be stored

- **GIVEN** a registry that gives no file, and one file that cannot be stored
- **WHEN** the step completes
- **THEN** the step names that file among the files that are not stored

#### Scenario: A path that is not possible

- **GIVEN** a registry that gives a file whose path leaves the folder of the step, and a link whose target no item can hold
- **WHEN** the step registers its results
- **THEN** each of the two is among the files that are not stored, and the registry gets neither

#### Scenario: A result that cannot be read

- **GIVEN** two results, and one of them cannot be read
- **WHEN** the step registers its results
- **THEN** the step completes with the other result, and it names the first one among the files that are not stored

### Requirement: The harness makes no list of the results itself

The harness SHALL NOT look through the folder of a step for its results, and the manifest SHALL NOT come from `ProvenanceCollector.getRecords()`. It SHALL leave out the `summary.md` of the host, and it SHALL infer the type of each file by `inferArtifactType`.

#### Scenario: The files of a step

- **GIVEN** a registry that gives `work/analysis.py`, `work/results.csv`, `work/plots/volcano.PNG`, and `work/run.log`
- **WHEN** the step registers its results
- **THEN** each file has an item with the SHA-256 of its bytes and the type of its extension

### Requirement: The extension of a result gives its type

`inferArtifactType` SHALL read the extension of the file name, with no regard to case. A folder name SHALL NOT give a type. An image or a PDF extension gives `figure`. A `.py`, `.r`, `.sh`, `.js`, `.ts`, or `.jl` extension gives `script`. An `.ipynb`, `.rmd`, or `.qmd` extension gives `notebook`. A `.log` extension gives `log`. Each other file gives `output`.

#### Scenario: The type comes from the extension alone

- **WHEN** `inferArtifactType` reads `volcano.PNG`, `a.py`, `run.log`, `n.ipynb`, and `figures/results.csv`
- **THEN** the types are `figure`, `script`, `log`, `notebook`, and `output`

### Requirement: The results of a step are recorded in its workflow

The answer SHALL be recorded in the workflow, thus a replay asks no host. An outage SHALL wait and ask again, and a refusal with the suspend flag SHALL pause the step, as at `register`.

#### Scenario: An outage at the results

- **GIVEN** a registry that gives a transient failure and then the results
- **WHEN** the step asks for its results
- **THEN** the step waits, and it completes with the results

#### Scenario: A replay after the results

- **GIVEN** a step whose results are recorded, and a host that now gives a different answer
- **WHEN** the workflow runs again
- **THEN** the step has the recorded results without the ones that its registration dropped, and it does not ask the host

### Requirement: The machine of a step goes before its results are listed

The step SHALL release its machine after the last command of its agent and before `resultsOf`, because a program that a command left in the background writes until its machine goes. The release SHALL return after the machine is gone. A machine that does not go within one minute is in the log, and the step goes on.

#### Scenario: A program in the background

- **GIVEN** a command that left a program in the background
- **WHEN** the agent of the step ends
- **THEN** the machine is released before the registry gets the question for the results

### Requirement: The registry gives the version that a step read

For each read of a file of the project, of another analysis, or of the own analysis that the disk does not hold, the harness SHALL ask `versionsRead` of the registry for all paths in one call. The answers SHALL be in the order of the paths:

- `version`, with the size: the version that the step could read.
- `absent`: the step could not read the path. A host SHALL give it only when it knows this.
- `unknown`: the host has no record for the path.

#### Scenario: A file that changed during the step

- **GIVEN** a registry that gives `v1` for a file whose version is `v2` now
- **WHEN** the step registers its results
- **THEN** the input has the hash `version:v1`

#### Scenario: A path that is not canonical

- **GIVEN** a capture that names a path that is not canonical, and a record of the harness in another analysis
- **WHEN** the step registers its results
- **THEN** the harness asks the registry for neither, and the two inputs are dropped with a warning

#### Scenario: A member of a dataset

- **GIVEN** a read of `/project/ir1/cells/c/0/0`, and a registry that gives `v3` for it
- **WHEN** the step registers its results
- **THEN** the input has the hash `version:v3`, and not the version of the item `cells`

### Requirement: The evidence never goes on without the answer

The question for the versions SHALL fail as `register` does: the step waits for the end of an outage, and it never goes on without the answer.

#### Scenario: An outage at the versions

- **GIVEN** a registry that gives a transient failure and then the versions
- **WHEN** the step registers its results
- **THEN** the step waits, and each input has its version

### Requirement: The evidence takes the version of the registry

A file of the project SHALL get the hash `version:` with the version of the answer, and no byte of it is read. A file of an analysis SHALL get the SHA-256 of its bytes at that version: from the item whose stored version is the same, else from the bytes. No item time and no second listing takes part.

#### Scenario: A file of the project

- **GIVEN** a step that read `/project/ir1/raw/a.fastq`, and a registry that gives the version `v7`
- **WHEN** the step registers its results
- **THEN** the input has the hash `version:v7` and the size of the answer, and no byte of the file is read

#### Scenario: An output of another analysis

- **GIVEN** a read of an output of another analysis, and a registry that gives the version that the item holds as its stored version
- **WHEN** the step registers its results
- **THEN** the input has the hash of the item, and no byte of the file is read

#### Scenario: An output with another stored version

- **GIVEN** the same read, and an item with another stored version
- **WHEN** the step registers its results
- **THEN** the input has the hash of the bytes at the version of the answer

### Requirement: A read with no version keeps its path

An `absent` read SHALL lose its edge with a count in the log, except the read of a tool. An `unknown` read SHALL keep its path with the hash `unknown:{runId}/{stepId}`, and a warning SHALL name it. The same hash SHALL stand for a version whose bytes cannot be read.

#### Scenario: An open that failed

- **GIVEN** a capture that names a path which the registry calls `absent`
- **WHEN** the step registers its results
- **THEN** the input is dropped

#### Scenario: A host with no record

- **GIVEN** a registry that gives `unknown`
- **WHEN** the step registers its results
- **THEN** the input has its path and the hash `unknown:{runId}/{stepId}`

### Requirement: A read tool and a download name their own version

A hash that a read tool gave SHALL stay for each answer of the registry. A file with a row in the download ledger SHALL take the version of the row when the host has none, and it SHALL take the source of the row when the versions are the same.

#### Scenario: A file that a read tool read

- **GIVEN** a tool that read a file at the version `v2`, and a registry that gives `absent`, `unknown`, or `v1` for it
- **WHEN** the step registers its results
- **THEN** the input has the hash `version:v2`

#### Scenario: A download during the step

- **GIVEN** a file that the step downloaded with the version `v1`, and a registry with no version for it
- **WHEN** a program of the step read it
- **THEN** the input has the hash `version:v1` and the source of the download

### Requirement: The harness ships the two answers for a disk

The harness SHALL export a realization of `versionsRead` and `resultsOf` for a host that keeps each file on a disk. A file whose change time is more than 2 seconds before the start of the step SHALL have its version of now, each other file SHALL be `unknown`, and a path with no regular file SHALL be `absent`. The results SHALL be the regular files of the folder of the step, with no link, and with no file below an ignored folder.

#### Scenario: A file that changed after the last profile

- **GIVEN** a file that changed after its item was written and one minute before the start of the step
- **WHEN** a step reads it
- **THEN** the answer has its version of now

#### Scenario: A file that changed during the step

- **GIVEN** a file that changed after the start of the step, with a modification time that a writer set back
- **WHEN** a step reads it
- **THEN** the answer is `unknown`

#### Scenario: A folder, a pipe, and a path that is not there

- **WHEN** a step opens each of them
- **THEN** each answer is `absent`, and the question does not wait

#### Scenario: The results on a disk

- **GIVEN** a folder of a step with a file, a link to it, and a file below `node_modules`
- **WHEN** the harness asks for the results
- **THEN** the answer has only the file

## MODIFIED Requirements

### Requirement: The manifest is reconciled against disk before registration

The registration of a step SHALL hash each result of the step from the bytes in the folder of the step, before it registers or stores one. It SHALL open each file below that folder by the confinement of the read surface. For a link it SHALL open the target.

- A result that is gone, or that is no regular file → it leaves the manifest, `collector.removeRecord(path)` is called, the counter `cortex.artifact.reconcile.dropped` (tagged `agent_id`) grows, and a debug line names it.
- A result that cannot be read → it leaves the manifest, and it joins the files that are not stored, with a warning. It SHALL NOT fail the step.
- Each other result → the entry takes the SHA-256 and the size of the bytes.

The registration SHALL also content-attest the
collector's tracked inputs via `attestInputs`: for each tracked input
that is not an `artifacts`-source read and lacks a valid content hash, it maps
the container path onto the host workspace tree, bounds it to
`{workspaceRoot}`, and hashes the file from disk. Each ref that gets a hash also
gets `size`, from the same `stat`. Thus a host reads the hash and the size of a
data input from the ref, not from its item.

The checks and the stats SHALL run one ref at a time, in ref order, thus the
drops keep that order. The hashes SHALL run after them in a queue of fixed width.
A bounded in-memory map of the process SHALL keep each hash, keyed on the host
path, `dev`, `ino`, `size`, `mtimeMs`, and `ctimeMs` of the stat. A hit SHALL
give the kept hash and read no byte: a step reads the same inputs as the steps
before it. An edit in place changes the mtime or the ctime, and a replacement
changes the inode, thus a hit is always the same bytes. The first failure in
ref order SHALL be the one that fails the step.

An input that is not a content-attestable file **of this analysis** SHALL be
dropped via `collector.dropInput` and SHALL NOT fail the step:

- An input resolving to a **directory** (e.g. `ls` of a mount) → dropped, logged at debug.
- An input resolving **outside the analysis tree**, at either the container-prefix or the workspace-root bound → dropped, logged at **warn** with the ref and a `boundSite` discriminator; the workspace-root record also carries the resolved host path (the container-prefix bound rejects the path before a host mapping exists).
- An input naming a path that is **not present** at reconcile, on the disk (`ENOENT`) and in the answer of the registry → dropped, logged at **warn** with the ref, its resolved host path, and `dropSite: "input-enoent"`.

Every input drop SHALL increment the `cortex.artifact.reconcile.input_dropped`
counter, tagged `agent_id` and `reason` (`directory`,
`container-prefix`, `workspace-root`, `missing`, or `unread`).

An out-of-tree read is out of scope rather than drift: the analysis tree mounts
at `/{resourceId}`, so a reported read of `/{resourceId}/..` names the container
root and describes nothing about the analysis. The capture hooks are meant to
filter such reads by data prefix, so the lineage graph already describes only
in-tree inputs — dropping a leaked one restores that graph. Dropping upholds
"never register a hashless lineage edge" exactly as a throw would, without
destroying a legitimate analysis over an untracked read, and it mirrors the
out-of-bounds *output* skip in the same function. Warn rather than debug is
deliberate: a directory read is ordinary, whereas an out-of-tree read means a
capture layer reported something it should have filtered — not worth a dead
analysis, but worth noticing.

An absent path is not drift either, and for a reason that belongs to the capture
layers: they report **attempted** operations, not completed ones. The Python
audit hook fires on the `open` audit event, which CPython raises before the open
is attempted; R's `trace()` fires at call entry over a
`normalizePath(mustWork = FALSE)` name. A read that failed therefore arrives
indistinguishable from one that succeeded, and the commonest source of them is
ordinary: displaying an uncaught traceback whose frame carries a relative
`co_filename` (every Cython frame — pandas' `.pxi`/`.pyx`) makes CPython open
`<entry>/<basename>` for every `sys.path` entry until one succeeds, and the
entries under the analysis mount become reported reads of files that were never
there. Nothing was consumed, so there is no edge to attest, and the step that
already produced its outputs is not made more correct by dying. Warn rather than
debug for the same reason as an out-of-tree read: the count of these is how a
reader tells a noisy capture layer from an artifact that genuinely vanished
under a step.

Fail-fast SHALL remain for a `stat` that fails any **other** way — the file is
there and cannot be read, which says something is wrong with the tree itself —
and no drop SHALL ever register a hashless lineage edge.

#### Scenario: Phantom file is dropped silently

- **GIVEN** the agent wrote `output/temp.csv` and later deleted it, but the registry gave it as a result (or the collector still holds a record)
- **WHEN** `hashResults` runs and stat fails with `ENOENT`
- **THEN** the entry for `output/temp.csv` is removed from the returned manifest, `collector.removeRecord("output/temp.csv")` is called, a debug line is logged, and `cortex.artifact.reconcile.dropped` is incremented once
- **AND** `output/temp.csv` reaches neither registration nor the vector index

#### Scenario: Every surviving output is re-hashed from disk

- **GIVEN** a result `output/clean.csv` whose on-disk size equals the size in the answer
- **WHEN** `hashResults` runs
- **THEN** the hash and the size of the entry come from the on-disk bytes

#### Scenario: An input that is not present at reconcile is dropped, not failed

- **GIVEN** the collector tracked a non-`artifacts` input read whose file is absent at reconcile time, on the disk and in the answer of the registry
- **WHEN** `attestInputs` runs
- **THEN** `collector.dropInput` is called for that ref, a warn record naming the ref, its resolved `hostPath`, and `dropSite: "input-enoent"` is emitted, `cortex.artifact.reconcile.input_dropped` is incremented with `reason: "missing"`, and the step does NOT fail
- **AND** the step's real outputs still reconcile and register, and no hashless lineage edge is registered

#### Scenario: A traceback's source-file probe does not fail the step

- **GIVEN** a step whose script lives in a declared dependency's `scripts/` directory and died with an uncaught pandas `KeyError`, so the capture layer reported a read of `runs/{runId}/{depStepId}/scripts/hashtable_class_helper.pxi` — a `sys.path` probe for the Cython frame's source, which never existed
- **WHEN** `attestInputs` runs
- **THEN** the ref is dropped from lineage and the step completes, while the real read of the script itself is attested with its on-disk hash

#### Scenario: A directory read is dropped from lineage, not failed

- **GIVEN** a tracked input that resolves to a directory (e.g. `ls` of a mount)
- **WHEN** `attestInputs` runs
- **THEN** `collector.dropInput` is called for that ref and the step does NOT fail

#### Scenario: An attested input carries its size

- **GIVEN** a tracked input read of a staged data file
- **WHEN** `attestInputs` runs
- **THEN** the ref carries the hash of the file and the `size` of its `stat`

#### Scenario: An input edited in place gets a new hash

- **GIVEN** an input that an earlier reconcile of the process hashed
- **WHEN** the file is rewritten with the same size and the same mtime, and `attestInputs` runs again
- **THEN** the ref carries the hash of the new bytes, because the ctime of the key changed

#### Scenario: A read resolving outside the analysis tree is dropped, not failed

- **GIVEN** a tracked input read of `/{resourceId}/..` — the container root, which maps to a host path above the workspace root
- **WHEN** `attestInputs` runs
- **THEN** `collector.dropInput` is called for that ref, a warn record naming the ref, its resolved `hostPath`, and `boundSite` is emitted, and the step does NOT fail
- **AND** the step's real outputs still reconcile and register


## REMOVED Requirements

### Requirement: The step manifest is a disk walk of the step directory

**Reason**: The registry gives the results. The requirement "The registry gives the results of a step" takes its place.

**Migration**: A host answers `versionsRead` and `resultsOf` of its registry.

### Requirement: An input that left the disk keeps its edge

**Reason**: The registry gives the version, and no item time takes part.

**Migration**: A host answers `versionsRead` and `resultsOf` of its registry.

### Requirement: An input of the own analysis that nothing names loses its edge

**Reason**: The answers `absent` and `unknown` of the registry say it.

**Migration**: A host answers `versionsRead` and `resultsOf` of its registry.

### Requirement: Each read of a project file is recorded

**Reason**: The requirement "The registry gives the version that a step read" takes its place.

**Migration**: A host answers `versionsRead` and `resultsOf` of its registry.

### Requirement: The host names the version of a file that no listing saw

**Reason**: The version comes from the record of the host, thus no time of the host takes part.

**Migration**: A host answers `versionsRead` and `resultsOf` of its registry.

### Requirement: The host never holds the end of a step

**Reason**: A step waits for the end of an outage, thus the evidence has no gap.

**Migration**: A host answers `versionsRead` and `resultsOf` of its registry.

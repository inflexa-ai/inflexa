# project-staging Specification

## Purpose
Defines what an embedder must keep true when it stages the files of a source
for the harness: one staged copy of each source, the layout that the harness
reads, a complete regular file at each path, the confinement of each path, the
record of each staged file, the exclusion of analysis outputs, and no size
bound. The harness holds no stager. How an embedder lists its storage and orders
and retries its changes is the design of that embedder.

## Requirements

### Requirement: Each source is staged once, in a root that the harness lays out

The embedder SHALL stage each file of an index root once, at `{root}/files/{path in index root}`, where `root` is the root of that index root in the view, the same in each project that attaches the index root. The harness SHALL mount `{root}/files` at `/project/{indexRootId}` for each index root of the view, SHALL write only under `{root}/profile`, and SHALL never mount the root itself.

#### Scenario: The path of a file mirrors the source

- **GIVEN** the source `src1` with an object `raw/a.fastq` in it
- **WHEN** the embedder stages the object
- **THEN** the bytes are at `{root of src1}/files/raw/a.fastq`, and an agent reads them at `/project/src1/raw/a.fastq`

#### Scenario: Two projects read one staged copy

- **GIVEN** a source `src1` that the projects `P` and `Q` attach
- **WHEN** an analysis of `P` and an analysis of `Q` read `/project/src1/raw/a.fastq`
- **THEN** both read the one staged copy at `{root of src1}/files/raw/a.fastq`, and the embedder staged it once

#### Scenario: Other entries of the root stay out of /project

- **GIVEN** an embedder that keeps its downloads in flight in a directory of the root of a source
- **WHEN** a script lists `/project`
- **THEN** it sees the source directories of its view only

### Requirement: A staged file is a complete regular file

The embedder SHALL write the bytes of a file outside `files/` and SHALL move them into place with one atomic rename. A reader SHALL never see a partial file under `files/`. The tree under `files/` SHALL hold only directories and regular files.

#### Scenario: A file in flight is absent

- **GIVEN** an upload to `src1` whose bytes are not complete yet
- **WHEN** a read tool reads `/project/src1/raw/b.fastq`
- **THEN** the tool gives `not_found`

#### Scenario: A download that fails leaves the earlier version

- **WHEN** a download of a file fails after half of its bytes
- **THEN** no partial file of that path appears under `files/`, the earlier version, if any, stays readable

### Requirement: A path under a source is confined

The embedder SHALL treat each object key as untrusted. It SHALL stage an object only when its key is a relative path whose segments are not empty and not `.` or `..`, of at most 1024 bytes of valid UTF-8, with no control character, line or paragraph separator, bidi format character, byte order mark, or backslash, and SHALL report each refused key.

#### Scenario: A bidi character in a key is refused

- **GIVEN** the storage of a source with a key that holds the character U+202E
- **WHEN** the embedder stages the source
- **THEN** it stages nothing for that key and reports the key as refused

#### Scenario: A file and a folder of one name do not clash

- **GIVEN** a source with the object `raw` and the objects under `raw/`
- **WHEN** the embedder stages the source
- **THEN** it refuses only the object that clashes, reports it, and stages each other object

### Requirement: Analysis outputs are never staged

The embedder SHALL exclude each output location of an analysis from the staged files, of each project that uses that storage. A sibling output SHALL be readable only at the canonical path of its analysis.

#### Scenario: The output folder of an analysis is skipped

- **GIVEN** an analysis whose output location is `analyses/A/` in the storage of the source `src1`
- **WHEN** the embedder stages the source
- **THEN** no file under `{root of src1}/files/analyses/A/` is staged

#### Scenario: The outputs of another project in a shared storage are skipped

- **GIVEN** a storage that the projects `P1` and `P2` use as a source, and an output location of an analysis of `P2` in it
- **WHEN** the embedder stages the source of `P1`
- **THEN** no file of that output location is staged for `P1`

### Requirement: A file that leaves the storage leaves the staged files

The embedder SHALL delete a staged file when its object no longer exists. An index root that leaves one project SHALL keep its staged files, its items, and its profile. When the embedder deletes an index root, it SHALL call `removeIndexRootProfiles` for it first, which deletes its items, and then SHALL delete the root of the index root.

#### Scenario: A deleted object is removed

- **GIVEN** a staged file `raw/a.fastq` of `src1`
- **WHEN** a person deletes the object, and the embedder stages the change
- **THEN** `/project/src1/raw/a.fastq` reads as `not_found`, and the next trigger deletes its item

#### Scenario: A source that leaves one project stays staged

- **GIVEN** a source `src2` that the projects `P` and `Q` attach
- **WHEN** a person removes `src2` from `P`
- **THEN** the staged files, the items, and the profile of `src2` stay, and an analysis of `Q` reads them

#### Scenario: A deleted source leaves no staged file

- **WHEN** the embedder deletes the source `src2`
- **THEN** it calls `removeIndexRootProfiles` for `src2`, and then it deletes the root of `src2`

### Requirement: Staging never blocks a turn or a run

No turn and no run launch SHALL wait for staging. A file SHALL become readable when its bytes are complete.

#### Scenario: An upload becomes readable

- **WHEN** a person uploads `raw/b.fastq` to the source `src1`
- **THEN** the embedder stages it, and `/project/src1/raw/b.fastq` becomes readable when its bytes are complete

### Requirement: Staging has no size bound

Staging SHALL NOT fail for the size of a source. When the staged bytes of a source pass 500 GB, the embedder SHALL raise an alert that a person sees.

#### Scenario: A large source is staged with an alert

- **GIVEN** a source of 800 GB
- **WHEN** the embedder stages it
- **THEN** it stages each file, and a person sees an alert that the source passed 500 GB

### Requirement: The root of a source is under the session volume on a subPath host

On a host whose sandboxes mount the session volume by `subPath`, the root of each source SHALL be under the root of that volume, the same as each workspace root.

#### Scenario: A root outside the session volume fails the sandbox

- **GIVEN** a K8s host whose root of a source is not under the root of the session volume
- **WHEN** the harness creates a sandbox whose view names that source
- **THEN** the creation fails with an error that names the root, and no sandbox mounts a directory that the harness cannot address

### Requirement: A write of the stager stays in the files of its source

The embedder SHALL write and delete no byte outside the `files` directory of a source for an object of that source, also when a parent directory on the host is a symlink.

#### Scenario: A traversal key is refused

- **GIVEN** the storage of a source with the key `../../src9/files/x.csv`
- **WHEN** the embedder stages the source
- **THEN** it stages nothing for that key, writes and deletes nothing outside the `files` directory of the source, and reports the key as refused

### Requirement: One writer changes the files of an index root at a time

At most one writer of the embedder SHALL change the files of a source at a time, thus the changes of one path never interleave with those of another writer.

#### Scenario: A retry during a stage

- **GIVEN** a writer that stages a new version of `raw/a.fastq` of `src1`, and a retry of the same change that starts before the writer completes
- **WHEN** both reach the path
- **THEN** only one of them changes the file at a time

# Spec Delta

## ADDED Requirements

### Requirement: One writer changes the files of an index root at a time

At most one writer of the embedder SHALL change the files of a source at a time, thus the changes of one path never interleave with those of another writer.

#### Scenario: A retry during a stage

- **GIVEN** a writer that stages a new version of `raw/a.fastq` of `src1`, and a retry of the same change that starts before the writer completes
- **WHEN** both reach the path
- **THEN** only one of them changes the file at a time

## MODIFIED Requirements

### Requirement: A staged file is a complete regular file

The embedder SHALL write the bytes of a file outside `files/` and SHALL move them into place with one atomic rename. A reader SHALL never see a partial file under `files/`. The tree under `files/` SHALL hold only directories and regular files.

#### Scenario: A file in flight is absent

- **GIVEN** an upload to `src1` whose bytes are not complete yet
- **WHEN** a read tool reads `/project/src1/raw/b.fastq`
- **THEN** the tool gives `not_found`

#### Scenario: A download that fails leaves the earlier version

- **WHEN** a download of a file fails after half of its bytes
- **THEN** no partial file of that path appears under `files/`, the earlier version, if any, stays readable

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

## REMOVED Requirements

### Requirement: Each staged file has a record that names its bytes
**Reason**: The harness lists the files of an index root through `HostFiles`, thus it needs no record of an embedder.
**Migration**: An embedder that stages keeps its own state of the staged copies.

### Requirement: A record with a hash names exactly the bytes at its path
**Reason**: No record of the harness holds a hash of a staged file.
**Migration**: The order of the writes of a stage is the design of the embedder.

### Requirement: A linked file can change between two passes
**Reason**: The version of a listed file changes with each edit in place, because the host reads it from the file.
**Migration**: None.

### Requirement: One writer changes a source at a time
**Reason**: The item record changes what it states.
**Migration**: See the requirement "One writer changes the files of an index root at a time".

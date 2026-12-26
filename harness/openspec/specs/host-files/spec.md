# host-files Specification

## Purpose

Defines the one port through which the harness reads files on the host: how a folder is listed, how ranges of a file are read at a version, who decides where the bytes are, and what the harness ships for a disk.

## Requirements

### Requirement: The harness reads files through one port of the host

The embedder SHALL give the harness one port, `HostFiles`, with `list` and `read`. It SHALL serve the own tree of a session, the tree of another analysis, and the files of an index root. Each host read of a path that an agent or a person names SHALL use it, after the decision of `ReadAccess`. No caller SHALL know if the bytes come from a disk or from a storage, and the path of a file SHALL NOT change when its place changes.

#### Scenario: The same tool result from a disk and from a storage

- **GIVEN** the same files in a folder of a disk and in a storage that serves ranges
- **WHEN** `list_files`, `read_file`, `grep`, and `file_stat` run over each of the two
- **THEN** the results are equal

#### Scenario: A refused path never reaches the host

- **WHEN** an agent reads a path outside its view
- **THEN** the tool gives `out_of_scope`, and the port gets no call

### Requirement: A listing gives pages with versions

A page SHALL give the path, the version, the size, and the time of each file, and the direct folders. A recursive listing SHALL give each file below the folder and no folder. An absent folder and an empty folder SHALL give the same page: no entry and no cursor. The recursive listing of a whole index root is the exception, because the harness reads a file that no page names as gone: a host that can tell SHALL refuse the listing when the root is not there, or when the entry that the next page starts at is not there any more. A host is not required to find each change of a folder during its listing. A page with no entry and a cursor SHALL NOT end the listing. The pages of a folder that does not change SHALL give each entry exactly one time. The harness SHALL treat a page as a failure of the host when it names a path that is not below its folder, or when its cursor is the cursor of the page before.

#### Scenario: A folder of more than one page

- **GIVEN** a folder with 2,500 files
- **WHEN** the harness lists it with a page size of 1,000
- **THEN** the pages give each file one time, and the last page has no cursor

#### Scenario: An empty page in the middle

- **GIVEN** a storage that gives a page with no entry and a cursor
- **WHEN** an agent lists the folder
- **THEN** the listing holds the entries of the pages after it

#### Scenario: A folder of a drive that goes during its listing

- **GIVEN** a drive on a disk with the files `a/1`, `a/2`, and `b`, and a listing whose first page stopped in `a`
- **WHEN** the folder `a` goes, and the harness asks for the next page
- **THEN** the host refuses the page, and no item and no note changes

#### Scenario: A change during a listing that the host does not find

- **GIVEN** a drive on the disk of a person, and a listing that runs
- **WHEN** a folder goes between the read of its name and the read of its facts, or before the walk goes into it, or another folder with the same next entry takes its place
- **THEN** the change counts as a change by the person: the listing can end as complete without the files of the folder, and their items and notes go
- **AND** the next listing gives the new state of the disk

#### Scenario: A folder that is not there

- **WHEN** an agent lists a folder with no entry that is not a root
- **THEN** `list_files` gives `not_found`

#### Scenario: A page names a path outside its folder

- **WHEN** the host answers a listing of `raw` with the entry `raw/../.sandbox/a`
- **THEN** the listing is a failure, and no tool can read that path

### Requirement: The host merges a folder above the step folders

A step folder of the own tree SHALL have one place: the disk while its folder is there, else the storage. For a folder that holds entries of the two places, the host SHALL give the entries of each step folder from its one place, and a folder that is in the two places SHALL be one entry. The pages SHALL give each entry one time, also when a step folder goes from the disk to the storage between two pages: the storage SHALL give the entries of that folder that the disk did not give before. A file of the run folder itself, and a file below `imports/`, SHALL come from the disk while the disk holds it, else from the storage.

#### Scenario: One step on the disk and one in the storage

- **GIVEN** a run with step `a` on the disk and step `b` in the storage, and an old copy of `a` in the storage
- **WHEN** an agent lists the run with its subfolders
- **THEN** the listing gives the files of `a` from the disk and the files of `b` from the storage, each one time

#### Scenario: A run folder that is in the two places

- **GIVEN** a run with one step on the disk and one step in the storage
- **WHEN** an agent lists `runs`
- **THEN** the listing gives the folder of the run one time

#### Scenario: A step folder moves between two pages

- **GIVEN** a listing of that run whose first page gave the files of `a` from the disk
- **WHEN** the folder of `a` leaves the disk before the next page
- **THEN** no file of `a` appears a second time

#### Scenario: A step folder of more than one page moves

- **GIVEN** a step folder with three files, and a first page that gave two of them from the disk
- **WHEN** the folder leaves the disk before the next page
- **THEN** the pages after it give the third file from the storage, one time

#### Scenario: The synthesis of a run is only in the storage

- **GIVEN** a run whose `synthesis.json` left the disk
- **WHEN** an agent lists the folder of the run
- **THEN** the listing gives `synthesis.json` from the storage, one time

### Requirement: A read names a version

A read SHALL ask for ranges of files at the version of a listing. An `ok` answer SHALL hold exactly the asked bytes of that version. When the host cannot give that version, the answer SHALL be `changed`. The harness SHALL then list and read one more time, and it SHALL give `changed` to the caller when the file changed again. It SHALL never join the bytes of two versions. The harness SHALL refuse an answer whose count of bytes is not the asked count.

#### Scenario: A file is replaced between the listing and the read

- **GIVEN** a listed file that a writer replaces before the read
- **WHEN** an agent reads its first lines
- **THEN** the tool gives the lines of the new file

#### Scenario: A file that changes at each read

- **WHEN** the second read of a tool gives `changed` too
- **THEN** the tool tells the agent that the file changes now, and it gives no bytes

#### Scenario: A step folder moves between two reads of one tool

- **GIVEN** a tool that read one file of a step folder on the disk
- **WHEN** the folder goes to the storage before the next read
- **THEN** the tool gives the bytes of the next file, and no error reaches the agent

#### Scenario: A short answer of a storage

- **WHEN** the host gives fewer bytes than the range asks for
- **THEN** the read is a failure, and no caller gets the bytes

### Requirement: The host can refuse a path

The host SHALL answer `refused` for a path that it does not serve to the session, and the tool SHALL give `out_of_scope` with one log record of the refusal.

#### Scenario: The project does not mount the drive any more

- **GIVEN** a session whose view named an index root that the project detached after that
- **WHEN** an agent reads a file of it, and the host answers `refused`
- **THEN** the tool gives `out_of_scope`

### Requirement: A failure of the host has a type

`list` and `read` SHALL give their failure as an `FsError`. A failed range SHALL cost no other range of its batch.

#### Scenario: One file of a batch fails

- **GIVEN** a batch of three ranges whose second one fails
- **WHEN** the harness reads it
- **THEN** the first and the third range have their bytes, and the second one has its error

### Requirement: A read has a bound

One `read` SHALL hold at most 100 ranges and at most 64 MiB together. The harness SHALL divide a larger work into calls inside these bounds, with a fixed count of calls at one time. The harness and the realization for a disk SHALL each refuse a page size, a count of ranges, or a range outside the bounds of the port, before they read anything.

#### Scenario: The first lines of a large file

- **GIVEN** a file of 1 GB
- **WHEN** an agent reads its first 20 lines
- **THEN** the harness reads one range of at most 64 KiB

#### Scenario: Some files of a batch change

- **GIVEN** a batch of files of one folder, of which some changed after the listing
- **WHEN** the harness reads their first bytes
- **THEN** it lists the folder one more time, and it reads the changed files again in one batch

### Requirement: The harness ships the realization for a disk

The harness SHALL export `createWorkspaceDiskFiles`, which reads below a host directory for each root by the confinement rules of the platform. A symlink that leaves the root SHALL give `refused`, and no byte and no entry of its target. A link that leads into the private directory of the harness SHALL give `refused` too. The realization SHALL refuse the tree of an analysis that the view of the session does not hold. A listing SHALL give a symlink as an entry with its own size, and a recursive listing SHALL NOT enter it. The version of a file SHALL change with its size, its change time, or its status time.

#### Scenario: A write during a read of the disk

- **GIVEN** a file that a script writes while the disk realization reads a range of it
- **WHEN** the facts of the open file differ before and after the read
- **THEN** the answer is `changed`

#### Scenario: A link into the records of the harness

- **GIVEN** a link in a step folder whose target is the private directory of the tree
- **WHEN** an agent lists the link, or reads a file through it
- **THEN** the tool gives `out_of_scope`

### Requirement: A listed file gives the time that it came to its path

Each file of a page SHALL give `changedAt`: the time when its version came to its path, on the clock of the host. No writer SHALL be able to set it. The realization for a disk SHALL give the change time of the inode. A storage can give the start of a long upload, thus the harness SHALL NOT use the time alone for a path that had an earlier version.

#### Scenario: A file with a modification time that was set back

- **GIVEN** a file on a disk whose modification time a writer set to an earlier day
- **WHEN** the harness lists its folder
- **THEN** `modifiedAt` is the earlier day, and `changedAt` is the time of the write

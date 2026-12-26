## ADDED Requirements

### Requirement: A listed file gives the time that it came to its path

Each file of a page SHALL give `changedAt`: the time when its version came to its path, on the clock of the host. No writer SHALL be able to set it. The realization for a disk SHALL give the change time of the inode. A storage can give the start of a long upload, thus the harness SHALL NOT use the time alone for a path that had an earlier version.

#### Scenario: A file with a modification time that was set back

- **GIVEN** a file on a disk whose modification time a writer set to an earlier day
- **WHEN** the harness lists its folder
- **THEN** `modifiedAt` is the earlier day, and `changedAt` is the time of the write

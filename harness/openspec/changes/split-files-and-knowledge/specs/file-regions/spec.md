# file-regions

## REMOVED Requirements

### Requirement: The regions belong to a project and to the key of a file
**Reason**: A file has one key, and no previous key exists.
**Migration**: "A region belongs to a project and to the one key of its file".

## ADDED Requirements

### Requirement: A region belongs to a project and to the one key of its file

A region MUST belong to a project and to the key of its file, and it MUST hold no path. A read MUST give the regions of that project and of that key only, the oldest first. A project MUST NOT see the regions that another project made on the same file.

#### Scenario: Two projects with one drive
- **GIVEN** a region that the project `p1` made on a file
- **WHEN** a host reads the regions of the same key for the project `p2`
- **THEN** the read gives none, and a rename and a delete with `p2` change nothing

#### Scenario: A renamed file
- **GIVEN** a region on `raw/a.tif`
- **WHEN** the file gets the name `raw/b.tif`, and a person opens it before the next look at the drive
- **THEN** the host gives the same key, and the read gives the region

#### Scenario: A new file at an old path
- **GIVEN** a region on `raw/a.tif`
- **WHEN** a person deletes the file and uploads another one with the same path
- **THEN** the host gives another key, and the read gives no region

#### Scenario: A move to another drive before the next look
- **GIVEN** a region on a file of the drive `src1`
- **WHEN** the file moves to the drive `src2`, and a host reads its regions before a look
- **THEN** the host gives the same key, and the read gives the region

#### Scenario: A rename of a region that is gone
- **WHEN** a host renames a region that does not exist
- **THEN** the function gives null

## MODIFIED Requirements

### Requirement: The files that a read can use

A read SHALL use only the first file of its grant, except for a slide in a folder and for a matrix folder of 10x, which can use each file of its grant. The version and the size of each used file SHALL be the ones of the grant.

#### Scenario: A grant with two files
- **WHEN** a grant has an H5AD file and a second file
- **THEN** the reader asks the storage only for the first one

#### Scenario: A member that changed
- **WHEN** a data file of a slide has another version than the grant names
- **THEN** the read is 409 `file_changed`

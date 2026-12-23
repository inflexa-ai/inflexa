# Spec Delta

## MODIFIED Requirements

### Requirement: A variation names where it shows

A variation SHALL have a name and at least one place where it shows: a column of a file, or a varying position of a set. The harness SHALL compute the values and their count for each place. It SHALL read a column from one bounded prefix of the file, and it SHALL say when the values cover only that prefix. The header of a file, the values of its column, and the column names of an item SHALL come from one reader of the table. A record that the prefix cuts SHALL give no value. A table with a record of another width than its header SHALL keep its column names and SHALL give no values.

#### Scenario: A column of a sample sheet

- **GIVEN** a CSV sheet with a column `treatment` that holds `LPS` and `vehicle`
- **WHEN** the agent submits the variation `treatment` with that column
- **THEN** the stored variation carries the two values, which the host read

#### Scenario: A table with a record of another width

- **GIVEN** a CSV file whose header has two names and one of whose records has three cells
- **WHEN** the agent names a column of it
- **THEN** the tool says that the host cannot read the file as a table, and the header of the file still gives the two names

#### Scenario: A column that is not there

- **WHEN** the agent names a column that the header of the table does not hold
- **THEN** the tool gives an error that names the columns of the table, and it accepts nothing

#### Scenario: A column in a file that the host cannot read

- **WHEN** the agent names a column of an h5ad file
- **THEN** the submission is accepted, and the stored place says that the host has no values

#### Scenario: A position of a file name

- **GIVEN** a set of 3,000 files over 1,000 subjects and 3 visits
- **WHEN** the agent submits the variation `visit` with that slot
- **THEN** the stored variation carries the count 3 and the values

### Requirement: A completed profile is stored and indexed

On success the body SHALL write the notes of the profile, and store the result in the ledger of the profile. A text that the store refuses (a NUL, or a half of a surrogate pair after a cut) SHALL go from the stored text, and it SHALL NOT fail the write. The scratch of the profiler SHALL be confined to `runs/data-profile/profile`.

The body MUST revoke the run authorization on each terminal path: success, no-op, failure, and a cancel. A pause is not a terminal path (see "The profile pauses in place"). On a cancel, the body revokes and then passes the cancel through (see "A host stops the profile"). `RunAuthorizer.revoke` is a notice (see the `host-hooks` capability). If `revoke` gives an `err`, the body MUST log the reason at the error level. The terminal outcome of the profile MUST NOT change.

The body SHALL write one row for each group (`input-group`), one for each variation (`input-dimension`), and one for each file or dataset with a note (`input`). It SHALL NOT write a row for a member that has no note of its own. The text of a row SHALL come from the note and the facts, with no model call. The row of a variation SHALL name a column with the count of its values, and it SHALL NOT hold a cell of the file. Two rows SHALL NOT share a key. A write SHALL replace the rows that the earlier profile of the same owner wrote, and it SHALL touch no row of another writer. The embedding and the write SHALL go in batches.

#### Scenario: One hit for many equal files

- **GIVEN** a drive with 3,000 files of one pattern, and a table with a note
- **WHEN** the body writes the rows of the profile
- **THEN** the index holds one row for the group and one row for the table, and no row for a member of the group

#### Scenario: A renamed group leaves no stale entry

- **GIVEN** an indexed profile
- **WHEN** the next profile gives a group another name
- **THEN** the index holds the row of the new name and not the old one
- **AND** the rows of step outputs, summaries, and syntheses remain

#### Scenario: Authorization revoked on failure

- **WHEN** the body throws after the run is authorized
- **THEN** it marks the profile failed and revokes the run authorization

#### Scenario: A revoke failure does not change a completed profile

- **GIVEN** a `RunAuthorizer` whose `revoke` gives an `err`
- **WHEN** the body completes a profile
- **THEN** the profile row stays `completed`, and the body emits `Profile complete` and no `failed` activity
- **AND** the body logs the reason of the `err` at the error level

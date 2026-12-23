## MODIFIED Requirements

### Requirement: A completed profile is stored and indexed

On success the body SHALL write the notes of the profile, and store the result in the ledger of the profile. A text that the store refuses (a NUL, or a half of a surrogate pair after a cut) SHALL go from the stored text, and it SHALL NOT fail the write. The scratch of the profiler SHALL be confined to `runs/data-profile/profile`.

The body MUST revoke the run authorization on each terminal path: success, no-op, failure, and a cancel. When the end starts a next attempt, that attempt takes the run session, and the body MUST NOT revoke it. A pause is not a terminal path. On a cancel, the body revokes and then passes the cancel through. `RunAuthorizer.revoke` is a notice (see the `host-hooks` capability). If `revoke` gives an `err`, the body MUST log the reason at the error level. The terminal outcome of the profile MUST NOT change.

The body SHALL write one row for each group (`project-file-group`), one for each variation (`dimension`), and one for each file or dataset with a note (`project-file`). It SHALL NOT write a row for a member that has no note of its own. The text of a row SHALL come from the note and the facts, with no model call. The row of a variation SHALL name a column with the count of its values, and it SHALL NOT hold a cell of the file. Two rows SHALL NOT share a key. A write SHALL replace the rows that the earlier profile of the same owner wrote, and it SHALL touch no row of another writer. The embedding and the write SHALL go in batches.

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
- **THEN** the profile row stays `completed`
- **AND** the body logs the reason of the `err` at the error level

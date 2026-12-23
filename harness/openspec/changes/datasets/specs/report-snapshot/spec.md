## MODIFIED Requirements

### Requirement: The harness pins a snapshot for one analysis at a point in time

The harness MUST give an operation that pins a `ReportSnapshot` for one analysis.
The pin reads the items of the steps, and it gives the set of artifacts that exist at
that moment. The moment is the time anchor of the report session.

An item keeps no history. Thus the set at a past moment is not recoverable later, and
the pin must happen at that moment.

The pin MUST include each file that a step wrote. A file of a session, an input, and the synthesis of a run are not
members. A dataset that a step wrote MUST NOT be a member, because a reference reads one file, and the path of a dataset
is a folder. An artifact whose bytes are gone stays a member, because it existed at the anchor. A reference to it then
fails at the value tier, and the reason names the real cause.

#### Scenario: The pin gives each registered artifact

- **WHEN** the pin runs for an analysis whose steps wrote three files
- **THEN** the snapshot holds one entry for each of the three files

#### Scenario: A dataset of a step is not a member

- **WHEN** a step wrote a table and a Zarr store, and the pin runs
- **THEN** the snapshot holds an entry for the table, and none for the store or for a file in it

#### Scenario: An analysis with no artifact gives an empty snapshot

- **WHEN** the pin runs for an analysis that holds no registered artifact
- **THEN** the snapshot holds no entry, and the pin reports no error

#### Scenario: An artifact that registers after the pin is absent

- **WHEN** a later run registers a new artifact after the pin
- **THEN** the snapshot from the earlier pin holds no entry for that artifact

#### Scenario: An artifact with unrecoverable bytes stays a member

- **WHEN** the pin runs for an analysis whose step wrote a file that is gone from the disk
- **THEN** the snapshot holds an entry for that file

#### Scenario: A session file is not a member

- **WHEN** the pin runs for an analysis that holds a file of a step, an input, and a file of a chat
- **THEN** the snapshot holds the file of the step only

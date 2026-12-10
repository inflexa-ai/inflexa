## MODIFIED Requirements

### Requirement: The harness pins a snapshot for one analysis at a point in time

The harness MUST give an operation that pins a `ReportSnapshot` for one analysis.
The pin reads the artifact ledger, and it gives the set of artifacts that exist at
that moment. The moment is the time anchor of the report session.

The artifact ledger holds one row for each path, and it keeps no history. Thus the
set at a past moment is not recoverable later, and the pin must happen at that
moment.

The pin MUST include each row whose owner is a run or that has a run, and each row with the role `input`.
A file that a session wrote outside a run (the owner is a thread or the analysis) is not a member of a report. An artifact
whose bytes are unrecoverable stays a member, because it existed at the anchor. A
reference to it then fails at the value tier, and the reason names the real cause.

#### Scenario: The pin gives each registered artifact

- **WHEN** the pin runs for an analysis that holds three registered artifacts
- **THEN** the snapshot holds one entry for each of the three artifacts

#### Scenario: An analysis with no artifact gives an empty snapshot

- **WHEN** the pin runs for an analysis that holds no registered artifact
- **THEN** the snapshot holds no entry, and the pin reports no error

#### Scenario: An artifact that registers after the pin is absent

- **WHEN** a later run registers a new artifact after the pin
- **THEN** the snapshot from the earlier pin holds no entry for that artifact

#### Scenario: An artifact with unrecoverable bytes stays a member

- **WHEN** the pin runs for an analysis that holds a row with `unrecoverable_at` set
- **THEN** the snapshot holds an entry for that artifact

#### Scenario: A session file is not a member

- **WHEN** the pin runs for an analysis that holds a run row, an `input` row, a session row of the owner thread, and a session row of the owner analysis
- **THEN** the snapshot holds the run file and the input file only

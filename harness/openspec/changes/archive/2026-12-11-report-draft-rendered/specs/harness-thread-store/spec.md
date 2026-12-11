## MODIFIED Requirements

### Requirement: listThreads gives the page state of each report

Each thread that `listThreads` gives MUST carry `reportPage`. It MUST be `null` for a thread whose type is not `report`. For a report thread it MUST be one of these states:

- `none`: the thread has no draft document and no recorded version.
- `draft`: the thread has a draft document and no recorded version. It carries `rendered`, which is true when a preview of the session wrote a page and stamped the render. It is the marker of the stamp, not a check of the disk. A change of the draft after a render MUST keep `rendered` true, because the page of the last preview stays.
- `recorded`: the thread has a recorded version. It carries the id of the version and the time of its newest record. A version that no record stamped gives the time of the version.

A recorded version MUST win over a draft. The order of the threads MUST stay the order of the listing. The read MUST send no statement more than a listing without the state.

#### Scenario: A report with no page

- **GIVEN** a report thread with no session state and no version
- **WHEN** `listThreads` runs for its analysis with the type `report`
- **THEN** the thread carries `reportPage` with the state `none`

#### Scenario: A report with a draft

- **GIVEN** a report thread whose session state holds a draft document that no preview rendered, and no version
- **WHEN** `listThreads` runs for its analysis
- **THEN** the thread carries `reportPage` with the state `draft` and `rendered` false

#### Scenario: A draft with a rendered page

- **GIVEN** a report thread whose session state holds a draft document that a preview rendered, and no version
- **WHEN** `listThreads` runs for its analysis
- **THEN** the thread carries `reportPage` with the state `draft` and `rendered` true

#### Scenario: A draft that changed after its render

- **GIVEN** a report thread whose draft document changed after a preview rendered it, and no version
- **WHEN** `listThreads` runs for its analysis
- **THEN** the thread carries `reportPage` with the state `draft` and `rendered` true

#### Scenario: A pinned report with no draft

- **GIVEN** a report thread whose session state holds a snapshot and no draft document
- **WHEN** `listThreads` runs for its analysis
- **THEN** the thread carries `reportPage` with the state `none`

#### Scenario: A recorded report

- **GIVEN** a report thread with a draft document and a recorded version `v-1`
- **WHEN** `listThreads` runs for its analysis
- **THEN** the thread carries `reportPage` with the state `recorded`, the version id `v-1`, and the time of `v-1`

#### Scenario: A record replaces the version

- **GIVEN** a report thread whose version `v-1` was recorded at `t1`
- **WHEN** a second record replaces the version at `t2`
- **THEN** the thread carries `reportPage` with the state `recorded`, the version id `v-1`, and the time `t2`

#### Scenario: A conversation has no page state

- **GIVEN** a conversation thread
- **WHEN** `listThreads` runs for its analysis
- **THEN** the thread carries `reportPage` `null`

#### Scenario: The state adds no statement

- **WHEN** `listThreads` runs for a page of 50 report threads
- **THEN** the read sends 2 statements, the same as a listing of 50 conversation threads

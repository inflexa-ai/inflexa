## ADDED Requirements

### Requirement: listThreads gives the page state of each report

Each thread that `listThreads` gives MUST carry `reportPage`. It MUST be `null` for a thread whose type is not `report`. For a report thread it MUST be one of these states:

- `none`: the thread has no draft document and no recorded version.
- `draft`: the thread has a draft document and no recorded version.
- `recorded`: the thread has a recorded version. It carries the id of the version and the time of its newest record. A version that no record stamped gives the time of the version.

A recorded version MUST win over a draft. The order of the threads MUST stay the order of the listing. The read MUST send no statement more than a listing without the state.

#### Scenario: A report with no page

- **GIVEN** a report thread with no session state and no version
- **WHEN** `listThreads` runs for its analysis with the type `report`
- **THEN** the thread carries `reportPage` with the state `none`

#### Scenario: A report with a draft

- **GIVEN** a report thread whose session state holds a draft document, and no version
- **WHEN** `listThreads` runs for its analysis
- **THEN** the thread carries `reportPage` with the state `draft`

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

### Requirement: Hard delete gives the ledger rows of the subtree to the analysis

In its one transaction, `purgeThread` MUST give each ledger row whose owner is an erased thread to the owner `analysis`, with no owner id, and it MUST keep the row. The store removes no file, and the host decides about the bytes, thus a row stays while its file can stay. The purge MUST NOT change a run row, a row of the owner analysis, or a row of a thread outside the subtree.

#### Scenario: The purge clears the session of the rows

- **GIVEN** a conversation thread `c-1` with a report thread `r-1`, a scratch row of each, a `write_file` row `notes/summary.md` of the owner analysis, a run row, and a scratch row of a different thread `c-2`
- **WHEN** `purgeThread` runs on `c-1`
- **THEN** each scratch row of `c-1` and `r-1` stays with the owner `analysis` and no owner id
- **AND** the row of `notes/summary.md`, the run row, and the row of `c-2` do not change

#### Scenario: A failed purge keeps the session of the rows

- **GIVEN** a subtree whose delete fails partway
- **WHEN** the failure occurs
- **THEN** each ledger row of the subtree keeps its owner thread

# Spec Delta

## ADDED Requirements

### Requirement: inspect_data_profile reads the index roots of the view in two scopes

No data-profile file SHALL exist in the workspace. The harness SHALL expose `inspect_data_profile`, which reads the rows of the index roots of the view. A session of an index root scope reads its own index root only. The conversation agent and each sandbox agent SHALL hold the tool, and its description SHALL say that no profile file exists.

The tool SHALL be bounded. `scope: "overview"` (the default) gives the overview, the accounting, and the count of the items. `scope: "items"` gives a page of the items (`page`, `pageSize`, default 20, at most 100) with their facts and notes, and it states `total` and `hasMore`. Each path and each pattern SHALL be a path that the read tools take. With the index roots, the overview SHALL give one entry for each, with its id and its name, and `items` SHALL take the `indexRootId` of one. With no `indexRootId`, `items` SHALL give the items of the one index root that holds a result. When more than one holds a result, it SHALL list the index roots, and it SHALL tell the agent to name one.

Each lifecycle state SHALL be a result and not an error: `ready`, `stale`, `pending`, `failed`, `absent`. A `failed` state SHALL carry the recorded time or null, and an earlier result SHALL be served as `stale`. A stale reason SHALL be a fact of the ledger row: an attempt that runs, or an attempt that failed, over an earlier result. A changed input set SHALL NOT be a reason, because the tool holds no current input set.

#### Scenario: The items carry facts and notes

- **GIVEN** a completed profile
- **WHEN** an agent calls the tool with `scope: "items"`
- **THEN** it gets each item with its path or pattern, its counts, its header, and its note

#### Scenario: The count of items is not the size of the dataset

- **GIVEN** a profile with 2 items over 3,001 files
- **WHEN** an agent calls the tool
- **THEN** the result gives both numbers

#### Scenario: A changed input set is not reported as stale

- **GIVEN** a `completed` row, and files of the index root that the stored profile never covered
- **WHEN** an agent calls `inspect_data_profile`
- **THEN** it receives `state: "ready"` and no `staleReason`

#### Scenario: A re-profile in flight is reported as stale

- **GIVEN** a row whose status moved to `running` while an earlier result is still stored on it
- **WHEN** an agent calls `inspect_data_profile`
- **THEN** it receives `state: "stale"` with the earlier profile and a `staleReason` that names the attempt

#### Scenario: A surviving prior profile is served as stale, not failed

- **GIVEN** a profile row whose latest attempt failed but which still carries an earlier result
- **WHEN** an agent calls `inspect_data_profile`
- **THEN** it receives `state: "stale"` with a `staleReason` that names the failed attempt

#### Scenario: The items of one index root

- **GIVEN** a view with the completed profiles of `src1` and `src2`
- **WHEN** an agent calls the tool with `scope: "items"` and `indexRootId: "src2"`
- **THEN** it receives the items of `src2` only

## MODIFIED Requirements

### Requirement: A completed profile is stored and indexed

On success the body SHALL write the notes of the profile, and store the result in the ledger of the profile. A text that the store refuses (a NUL, or a half of a surrogate pair after a cut) SHALL go from the stored text, and it SHALL NOT fail the write. The scratch of the profiler SHALL be confined to `runs/data-profile/profile`.

The body MUST revoke the run authorization on each terminal path: success, no-op, failure, and a cancel. When the end starts a next attempt, that attempt takes the run session, and the body MUST NOT revoke it. A pause is not a terminal path. On a cancel, the body revokes and then passes the cancel through. `RunAuthorizer.revoke` is a notice (see the `host-hooks` capability). If `revoke` gives an `err`, the body MUST log the reason at the error level. The terminal outcome of the profile MUST NOT change.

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
- **THEN** the profile row stays `completed`
- **AND** the body logs the reason of the `err` at the error level

### Requirement: A wholly quarantined tree needs no agent

A tree that the scan kept nothing of MUST NOT reach the agent. The body MUST complete on the census that it already holds: zero groups, with the full quarantine accounting and its reasons.

#### Scenario: A wholly quarantined tree

- **GIVEN** an index root whose files the scan quarantines in full
- **THEN** the body completes the profile with no groups and the full quarantine accounting, and it starts no sandbox and calls no model
- **AND** `inspect_data_profile` serves its structure scope as available

## REMOVED Requirements

### Requirement: inspect_data_profile gives the profile in two scopes
**Reason**: A scenario of the profile of an analysis goes.
**Migration**: See "inspect_data_profile reads the index roots of the view in two scopes".

### Requirement: Core profiles an already-staged input tree
**Reason**: The profile of an analysis is gone.
**Migration**: None. The profile of an index root covers the files (`index-root-data-profile`).

### Requirement: The staged-input manifest carries the size and mtime of each file
**Reason**: The profile of an analysis is gone.
**Migration**: None. The profile of an index root covers the files (`index-root-data-profile`).

### Requirement: The profile trigger and the profile run give their outcome as a Result
**Reason**: The profile of an analysis is gone.
**Migration**: None. The profile of an index root covers the files (`index-root-data-profile`).

### Requirement: The profile trigger starts its workflow through the run launcher
**Reason**: The profile of an analysis is gone.
**Migration**: None. The profile of an index root covers the files (`index-root-data-profile`).

### Requirement: The profile trigger authorizes the profile through a gate
**Reason**: The profile of an analysis is gone.
**Migration**: None. The profile of an index root covers the files (`index-root-data-profile`).

### Requirement: The profile pauses in place
**Reason**: The profile of an analysis is gone.
**Migration**: See "A pause of a profile is an outage only" in `index-root-data-profile`.

### Requirement: A host stops the profile
**Reason**: The profile of an analysis is gone.
**Migration**: None. The profile of an index root covers the files (`index-root-data-profile`).

### Requirement: The body passes the cancel of a stop through
**Reason**: The profile of an analysis is gone.
**Migration**: See "The body passes a cancel through" in `index-root-data-profile`.

### Requirement: The trigger records the person of a profile
**Reason**: The profile of an analysis is gone.
**Migration**: None. The profile of an index root covers the files (`index-root-data-profile`).

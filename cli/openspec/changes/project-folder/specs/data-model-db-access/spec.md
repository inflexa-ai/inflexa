## ADDED Requirements

### Requirement: The state of a source has its reads and its writes

`getSourceState(sourceId)`, `markProfilePending(sourceId)`, `markSourceBlocked(sourceId)`, `writeSourceState(sourceId, state)`, and `clearProfilePending(sourceId)` MUST read and write the `source_states`, `source_reports`, and `source_item_states` rows of the database of the server. No function MUST take a channel, because the dev build has its own `agent.dev.db`. `getSourceState` MUST give the state, the report, and `blocked` in one statement, and `null` when the source has no state row. `getSourceReport(sourceId)` MUST give the whole report, or `null`, for the detail of one source. `markProfilePending` MUST be one upsert that sets the pending mark, and `markSourceBlocked` MUST be one upsert that sets `blocked = 1` without changing `profile_pending`. `writeSourceState` MUST write in one transaction an upsert of the state row that writes the staged bytes and `blocked` (clearing `blocked = 0` when omitted or `false`, and preserving `blocked = 1` when `true`), an upsert of the report row, and the outcome of each live item of the pass into `source_item_states`: its state, its rule, its reason, and its counts of staged files, staged bytes, skipped files, and refused files. It MUST write the items in chunks of at most 1000, one upsert statement for each chunk, and MUST write no row whose outcome did not change. It MUST drop the outcome of an item that is gone or a tombstone, with no error. It MUST leave the pending mark as it is. Each of the two functions MUST make the state row when the source has none, and MUST give 0 changes and write no row when the source row is gone.

#### Scenario: The last write of a pass keeps a pending profile

- **GIVEN** source `s1` with a pending profile in its state row
- **WHEN** `writeSourceState(s1, state)` runs
- **THEN** the row keeps its pending profile, and takes the staged bytes and the report of `state`

#### Scenario: A state write for a deleted source

- **GIVEN** no source row `s9`
- **WHEN** `markProfilePending` and `writeSourceState` run for `s9`
- **THEN** each gives 0 changes, and no row exists

#### Scenario: The detail of one source reads the whole report

- **GIVEN** source `s1` with a report that holds its counts and 100 skipped paths, and source `s2` with no report
- **WHEN** `getSourceReport(s1)` and `getSourceReport(s2)` run
- **THEN** the first gives the whole report, with the 100 paths, and the second gives `null`

#### Scenario: A pass writes the outcome of each item

- **GIVEN** source `s1` with the items `i1`, `i2`, and `i3`, where a remove made `i3` a tombstone during the pass
- **WHEN** `writeSourceState(s1, state)` runs with `i1` staged (3 files, 90 bytes, 1 skipped), `i2` refused with a rule, and `i3` staged
- **THEN** `source_item_states` holds `i1` with its counts and `i2` with its rule, holds no new row of `i3`, and the function succeeds

#### Scenario: An unchanged pass writes no item row

- **GIVEN** source `s1` whose 2,000 item rows hold the outcome of the last pass
- **WHEN** `writeSourceState` runs again with the same outcomes
- **THEN** it sends two upserts of the items, and changes no row of `source_item_states`

## REMOVED Requirements

### Requirement: The state of a source is read and written

**Reason**: No start of the server reads the pending marks, thus `listPendingProfiles` goes.
**Migration**: None.

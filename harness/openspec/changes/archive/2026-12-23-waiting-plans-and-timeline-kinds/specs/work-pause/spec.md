## ADDED Requirements

### Requirement: A run that starts to wait for a person leaves a record

When a workflow of a run writes its row in the state `paused`, and no other workflow of the run holds the run credential suspended, the same transaction MUST write one record of the pause. Another workflow holds the credential suspended by the rule of the wait for the renewal: it is live, it waits in `paused`, and no resume reached it.

#### Scenario: A run that pauses leaves a record

- **GIVEN** a run with no paused workflow
- **WHEN** a step of the run writes its row in the state `paused`
- **THEN** the run has one record of a pause

### Requirement: The record of a pause holds the kind of the cause and stays

The record MUST hold the run id, the analysis id, the kind of the cause, and the time of the write. It MUST NOT hold the URL of a server or the reason of a host. It MUST stay when the wait ends.

#### Scenario: The record of a sign-in names no server

- **GIVEN** a run that pauses with the cause `sign-in` for the URL of an MCP server
- **WHEN** a reader reads the record
- **THEN** the record has `sign-in` and not the URL

#### Scenario: The record stays after the resume

- **GIVEN** a run that waits in `paused`
- **WHEN** a host resumes the run
- **THEN** the row of the pause is gone, and the record stays

### Requirement: One pause of a run leaves one record

Workflows of one run that pause at the same time MUST leave one record. A step of the pause that runs again after a crash MUST leave no second record.

#### Scenario: Two steps that pause together leave one record

- **GIVEN** a run whose steps `s1` and `s2` run
- **WHEN** the two steps pause at the same time with the cause `host`
- **THEN** the run has one record of a pause, with the cause `host`

#### Scenario: A pause after a resume leaves a new record

- **GIVEN** a run whose steps `s1` and `s2` wait in `paused`, and a resume that reached the two steps
- **WHEN** `s1` pauses again before `s2` removed its row
- **THEN** the run has two records

#### Scenario: A step of the pause that runs again

- **GIVEN** a pause that wrote its row and its record
- **WHEN** the same write runs again
- **THEN** the run has one record

### Requirement: Only a wait for a person leaves a record

A wait in `retrying`, a pause of a turn, a pause of a profile, and a pause with no run credential MUST leave no record. A hold moves a wait of a run from `retrying` to `paused`, thus it MUST leave a record by the same rules, at the time of the hold.

#### Scenario: The timer of an outage leaves no record

- **WHEN** a step of a run waits in `retrying`, and the timer ends the wait
- **THEN** the run has no record of a pause

#### Scenario: A pause with no run credential leaves no record

- **GIVEN** two workflows of a run that hold no run session
- **WHEN** the two pause
- **THEN** the run has no record of a pause

#### Scenario: A hold leaves a record

- **GIVEN** a run with a run credential whose one step waits in `retrying`
- **WHEN** a person holds the run
- **THEN** the run has one record, with the time of the hold

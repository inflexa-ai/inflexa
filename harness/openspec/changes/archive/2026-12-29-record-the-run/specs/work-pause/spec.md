## MODIFIED Requirements

### Requirement: A host stops active work

`CoreRuntime.work.stop(session, workId)` MUST end one work when it runs and when it waits in a pause. The stop MUST find the work in the `list` of the analysis of the session. A work that is not in that list MUST give `not_found`. Examples are a work of a different analysis, an unknown id, and a work that ended. A stop of a found work MUST give `stopped` with the item of the work. When the run canceler could not end the row of a run, the stop MUST reject, and it MUST NOT give `stopped`. The run is then still in the list, thus a second stop can end it.

#### Scenario: A stop of a paused turn through the surface

- **GIVEN** a turn that waits in `paused`
- **WHEN** a host calls `stop` with the turn id
- **THEN** the result is `stopped` with the item of the turn, the turn record is `aborted`, and the list of the analysis is empty

#### Scenario: A stop of work of a different analysis

- **GIVEN** a turn that waits in `paused`
- **WHEN** a host calls `stop` with the turn id and a session of a different analysis
- **THEN** the result is `not_found`, and the turn still waits

#### Scenario: A stop that does not end the run

- **GIVEN** a running run, and a database that refuses the end of its steps one time
- **WHEN** a host calls `stop` with the run id
- **THEN** the call rejects, and the run is still in the list of the analysis
- **AND** a second `stop` gives `stopped`, and the row of the run is `canceled`

## MODIFIED Requirements

### Requirement: Work waits out an outage of the host where it can record no pause

Two kinds of places can record no pause: a replay of a build that passed before the restart, and the recorded steps that read the host before the work of a run starts. When the host throws `HostOutage` there, the work MUST wait and try again until the host answers. The wait MUST record no operation in the workflow. A stop of the work MUST end the wait.

#### Scenario: The host restarts during an outage

- **GIVEN** a step that built its agent, and a host that restarts while its catalog service does not answer
- **WHEN** the recovered step builds its agent again
- **THEN** the step waits, and it goes on when the catalog answers

#### Scenario: A step starts during an outage

- **GIVEN** a host that throws `HostOutage` from the project view
- **WHEN** a run starts a step
- **THEN** the run does not fail, and the step starts when the host answers

#### Scenario: A stop ends the wait

- **GIVEN** a recovered workflow that waits out an outage
- **WHEN** a person stops the work
- **THEN** the wait ends with the cancellation, and the workflow builds no agent

## ADDED Requirements

### Requirement: A long wait in place shows as `retrying`

Work that waits in place for about 1 minute MUST show in the list of the active work as `retrying`, with the cause `outage` and the time of the next attempt. A shorter wait MUST show nothing. When the host answers, the work MUST show as active with no wait, also when the process that waited is gone. The wait MUST NOT change the row of a recorded pause of the same workflow. The row of the wait MUST hold no run session, thus the run credential does not read as suspended.

#### Scenario: A long outage

- **GIVEN** a recovered step that waits in place
- **WHEN** the outage lasts longer than 1 minute
- **THEN** the list gives the step as `retrying` with the cause `outage` and `retryAt`, and as active with no wait after the host answers

#### Scenario: A short outage

- **WHEN** the host answers before 1 minute ends
- **THEN** no row was written

#### Scenario: The host restarts during the wait

- **GIVEN** a step that shows as `retrying` because it waits in place
- **WHEN** the host restarts, and its service answers before the first attempt of the recovered step
- **THEN** the step shows as active with no wait, and the run completes

#### Scenario: A step in a pause recovers during an outage

- **GIVEN** a step that waits in `paused` for a person
- **WHEN** the host restarts, and the recovered step waits in place for longer than 1 minute
- **THEN** the row stays the row of the pause, and a resume completes the run

### Requirement: A person controls a long wait in place

A resume of work that shows as `retrying` in place MUST start the next attempt at once. A hold MUST stop the attempts and show the work as `paused`, until a resume or a stop. A stop MUST remove the row, and the wait MUST NOT write it again.

#### Scenario: Try now

- **GIVEN** a step that shows as `retrying` in place
- **WHEN** a person resumes the work
- **THEN** the next attempt starts within a few seconds

#### Scenario: Hold

- **GIVEN** a step that shows as `retrying` in place
- **WHEN** a person holds the work, and the host answers
- **THEN** the step makes no attempt and shows as `paused`, and a resume starts the attempt

#### Scenario: A restart during a hold

- **GIVEN** a step that a person held in place
- **WHEN** the host restarts, and its service answers
- **THEN** the step still shows as `paused`, and it goes on only after a resume

#### Scenario: Two steps wait in one run

- **GIVEN** a run whose dispatch of two steps waits in place
- **WHEN** a person resumes the run
- **THEN** each of the two starts its next attempt

#### Scenario: A stop of a long wait

- **GIVEN** a step that shows as `retrying` in place
- **WHEN** a person stops the work
- **THEN** the wait ends, and no row of the work stays

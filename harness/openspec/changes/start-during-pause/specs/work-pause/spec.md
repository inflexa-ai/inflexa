## ADDED Requirements

### Requirement: Work that starts under a suspended credential waits for the resume

A run can start new work while a pause holds its credential suspended: a step whose dependencies ended, and a turn of the run agent. When the host refuses the credential at the first read of the project view of that work, the work MUST wait until the resume, or until that pause ended. Then it MUST read the view again and go on. The wait MUST NOT write a pause of its own, thus one resume of the run ends it.

#### Scenario: A step starts while a different step waits for a person

- **GIVEN** a run whose step `S1` waits in `paused`, and whose step `S3` depends on `S2`
- **AND** a host that refuses the project view under the suspended credential
- **WHEN** `S2` ends
- **THEN** the run and `S1` do not fail, and the run has one pause
- **AND** a resume of the run completes `S1`, `S2`, and `S3`

#### Scenario: An event wakes the run agent during a pause

- **GIVEN** a run whose step waits in `paused`, and a host that refuses the project view under the suspended credential
- **WHEN** an event of the run starts a turn of the run agent
- **THEN** the turn waits, and the run does not fail
- **AND** the turn goes on after the resume

### Requirement: A failed first read with no suspended credential fails the work

A refusal of the credential while no pause of the run holds it suspended MUST fail the work. A failure of the project view that is not a refused credential MUST fail the work with no wait.

#### Scenario: A refused view with no pause fails the work

- **GIVEN** a run with no pause, and a host that refuses its credential
- **WHEN** a step of the run reads the project view
- **THEN** the step fails

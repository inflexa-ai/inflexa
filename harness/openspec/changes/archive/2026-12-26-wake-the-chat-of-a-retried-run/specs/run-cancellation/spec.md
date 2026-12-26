## ADDED Requirements

### Requirement: Each end from outside wakes the chats that follow the run

A stop, the end of a dead run, and the end of a paused run that a retry continues MUST wake each thread whose `run.failed` item has the wake flag. The wake turn MUST be no child of the work that ended the run. The workflow that ends a retried run MUST wake the threads after its step, because DBOS refuses the start of a workflow in a step.

#### Scenario: Another person retries a paused run

- **GIVEN** a paused run of `u1`, and a free chat that follows it
- **WHEN** `u2` retries the run
- **THEN** a wake turn of the chat starts

#### Scenario: A person stops a run

- **GIVEN** a paused run, and a free chat that follows it
- **WHEN** a person stops the run
- **THEN** a wake turn of the chat starts

#### Scenario: A step ends a dead run

- **GIVEN** a run whose workflow is dead, and a free chat that follows it
- **WHEN** a launch in a step of another workflow ends the run
- **THEN** a wake turn of the chat starts, and it is no child of that workflow

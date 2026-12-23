## MODIFIED Requirements

### Requirement: A pause is a durable wait in the body of its workflow

The workflow that meets a cause MUST wait inside its body with `DBOS.recv`, on a topic that holds the id of the pause. It MUST NOT cancel itself, and it MUST stay an active workflow. A recovery after a crash MUST return to the same wait from the checkpoints. A recovery MUST NOT resume the work.

A pause for a person suspends the run credential, thus the host refuses that credential to each workflow of the run until the resume. A recovery builds the agent of a workflow again. When the build passed before the recovery, and the host refuses the credential now, the workflow MUST NOT fail while a pause of its work holds the credential suspended. It MUST wait until a resume renewed the credential, or until that pause ended. Then it MUST build its agent again and continue from its checkpoints. A cancel of the waiting workflow MUST end its wait, and the workflow MUST NOT build its agent again. This wait MUST NOT record an operation of the workflow. It applies to the workflow that paused, and to each other workflow of the run that builds an agent.

A refusal while no pause of the work holds the credential suspended MUST fail the build as before.

Work inside a step MUST NOT pause, because a step cannot wait for a message. There the failure MUST leave as before.

#### Scenario: A paused run survives a restart

- **GIVEN** a run whose sandbox step waits in `paused`
- **WHEN** the host stops and starts again
- **THEN** the step waits in `paused` again, its row of the pause is unchanged, and no model request runs

#### Scenario: No workflow ends canceled for a pause

- **WHEN** a run pauses with the cause `host`
- **THEN** the status of its workflow is `PENDING`, and not `CANCELLED`

#### Scenario: The host refuses the suspended credential after a restart

- **GIVEN** a run whose step `S1` waits in `paused` and whose step `S2` waits for the model, and a host that refuses the suspended credential
- **WHEN** the host stops and starts again
- **THEN** no step fails, the row of the pause is unchanged, and `S1` sends no model request
- **AND** a resume renews the credential, and the run completes with both steps

#### Scenario: A refusal with no suspended credential fails the build

- **GIVEN** a workflow whose build passed before a recovery, and no pause of its work
- **WHEN** the host refuses the credential at the build of the recovery
- **THEN** the workflow fails with the refusal

#### Scenario: A cancel ends the wait of a recovery

- **GIVEN** a recovered workflow that waits for the renewal of the suspended credential
- **WHEN** a cancel reaches the workflow, alone or with its run
- **THEN** the wait ends with no more build, and the status of the workflow is `CANCELLED`

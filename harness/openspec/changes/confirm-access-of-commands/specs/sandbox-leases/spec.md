## ADDED Requirements

### Requirement: A command runs only while the host confirms the access of its work

The sandbox part of `assembleCoreRuntime` MUST take an optional gate `confirmAccess: (session: SpawnSession) => ResultAsync<void, GateFailure>`. When it is absent, an exec asks nothing.

`exec` MUST ask the gate with the session of its lease before the submit of each command. When the submit is later than 30 s after the confirmation, for example after a wait for a machine, `exec` MUST ask again. While the command runs, the exec asks each 30 s (see the harness-sandbox-exec spec).

A transient failure is an outage of the host. Before the submit, `exec` MUST wait for the end of the outage, and it MUST start no command. A wait of `exec` for the host MUST be a wait in place of the work (see the work-pause spec), thus a person can see it, hold it, and stop it.

Each other failure is a refusal. A refusal MUST end the command as a cancel does: the module MUST release the lease, thus the machine goes away and the capacity is free. The release MUST repeat until it lands. Each other failure of an exec under the gate MUST release the lease too, because its command can still run and nothing asks the host for it. The next command needs a new acquire. The outputs of earlier commands stay. The files that the refused command wrote stay on the disk with no record. The refusal MUST NOT be a result of the tool. With `suspend: true`, the work MUST pause with the cause `host` and the reason. With `credential: true`, the work MUST pause with the cause `credential`. With no flag, the work MUST fail, and its text MUST NOT hold the reason of the host.

#### Scenario: The host refuses while a command runs

- **GIVEN** a command that runs, and a host that begins to refuse
- **WHEN** 30 s pass after the last confirmation
- **THEN** the exec ends with the refusal, the machine is gone, and the lease is released

#### Scenario: The host refuses before the submit

- **GIVEN** a gate that gives `err({ reason: "r", suspend: false })`
- **WHEN** an agent runs a command
- **THEN** no command runs, the lease is released, and the work fails

#### Scenario: The answer to the submit is lost

- **GIVEN** a host with a gate, and a submit whose answer does not come back
- **WHEN** the exec fails
- **THEN** the lease is released, and the machine is gone

#### Scenario: The database does not answer at a refusal

- **GIVEN** a refused command, and a database that does not answer
- **WHEN** the database answers again
- **THEN** the lease is released, and then the refusal reaches the work

#### Scenario: An outage before the submit

- **GIVEN** a gate that gives a transient failure and then `ok`
- **WHEN** an agent runs a command
- **THEN** the command runs one time, after the `ok`, and the model sees no failure

#### Scenario: A wait for a machine outlasts the confirmation

- **GIVEN** a lease that waits for its machine for longer than 30 s
- **WHEN** the machine is ready, and the host refuses now
- **THEN** no command runs

#### Scenario: A refused credential pauses the work

- **GIVEN** a gate that gives `err({ reason: "r", suspend: false, credential: true })` while a command of a step runs
- **WHEN** the exec asks the gate
- **THEN** the step pauses with the cause `credential`, and the machine is gone
- **AND** after the resume, the agent can acquire a sandbox and run the command on a new machine

#### Scenario: A refusal with the suspend flag

- **GIVEN** a gate that gives `err({ reason: "account_frozen", suspend: true })`
- **WHEN** the exec asks the gate
- **THEN** the work pauses with the cause `{ kind: "host", reason: "account_frozen" }`

#### Scenario: A host with no gate

- **GIVEN** a runtime with no `confirmAccess`
- **WHEN** an agent runs a command
- **THEN** the command runs, and its events go out as they arrive

## MODIFIED Requirements

### Requirement: A refused spawn pauses the start of the machine

The module MUST pass the label gate before each spawn, and the gates `resolveReadVolume` and `confirmStart` when the host gives them (see the sandbox-read-volume spec). A refusal of one of them with the suspend flag MUST pause the start of the machine under the work of the consumer, and a release MUST end that pause. `acquire` MUST continue to wait, and it MUST write the pause part to the stream of the consumer: each state of the wait, and its end. A refusal of one of them with the transient flag MUST pause that start in `retrying` with the cause `host` and the code of the outage, and the timer of the pause MUST ask the host again. No machine MUST run a command without the answer of the host. No person resumes the work of an index root, thus a refusal with the suspend flag MUST end its lease, and a transient refusal MUST wait as for an analysis. The wait for an outage has no end of its own (see the work-pause spec). When a host gives an empty schedule, an analysis waits in `paused` for a person, and the lease of an index root MUST end: `acquire` MUST give `refused` with the reason `a service of the host does not answer`, and not with the reason of the host. Each other refusal MUST end the lease, and `acquire` MUST give `refused` with the reason of the host. A start that fails or throws MUST also end the lease, and `acquire` MUST give `failed`.

#### Scenario: A resume of the run reaches the pause of the lease

- **GIVEN** a label hook that gives `err({ reason: "account_frozen", suspend: true })` and then `ok`
- **WHEN** a step acquires a lease, and the user resumes the run
- **THEN** the start of the machine waits under the run before the first spawn, and after the resume the machine starts

#### Scenario: The stream of the consumer shows the pause

- **GIVEN** a lease that meets a refusal with the suspend flag at the label gate
- **WHEN** the `acquire_sandbox` call of the step waits
- **THEN** the stream of the step holds a `data-pause` part of the start of the machine, and the part reads `running` after the resume

#### Scenario: A refusal with no suspend flag

- **GIVEN** a label hook that gives `err({ reason: "no_quota", suspend: false })`
- **WHEN** a step acquires a lease
- **THEN** `acquire` gives `refused` with the reason `no_quota`, and no machine starts

#### Scenario: A start that throws

- **GIVEN** a hook of the host with a defect, which throws in the start of the machine
- **WHEN** a step acquires a lease
- **THEN** `acquire` gives `failed`, and the lease holds no capacity

#### Scenario: A release during the pause

- **GIVEN** a lease that waits at the label gate
- **WHEN** a host cancels the run
- **THEN** the pause ends, no row of the pause stays, and the lease is released

#### Scenario: A release after the row of the pause went

- **GIVEN** a lease that waits at the label gate, and a cancel of the run that deleted the row of its pause
- **WHEN** the lease is released
- **THEN** the start ends, and the lease holds no capacity

#### Scenario: An outage at a gate of the machine

- **GIVEN** a label hook, or a gate `resolveReadVolume`, that gives `err({ reason: "r", suspend: false, transient: true })` and then `ok`
- **WHEN** a step of a run acquires a lease
- **THEN** the start of the machine waits in `retrying` under the run with the cause `{ kind: "host", reason: "service_unavailable" }`
- **AND** the timer asks the host again, and the machine starts with no person

#### Scenario: An outage at the start of the machine of a profile

- **GIVEN** the profile of an index root, and a label hook that gives `err({ reason: "r", suspend: false, transient: true })` and then `ok`
- **WHEN** the profile acquires its lease
- **THEN** the start waits in `retrying`, and the machine starts after the timer

#### Scenario: An outage with an empty schedule at the machine of an index root

- **GIVEN** a host with an empty schedule for an outage, and a label hook that gives a transient refusal
- **WHEN** the profile of an index root acquires its lease
- **THEN** `acquire` gives `refused` with the reason `a service of the host does not answer`, and the lease is released

#### Scenario: A release during an outage

- **GIVEN** a start of a machine that waits for the end of an outage
- **WHEN** the lease is released
- **THEN** `acquire` gives `refused`, no pause row of the start stays, and no machine starts
- **AND** the stream of the consumer shows the wait as `running` with the end `abort`

#### Scenario: A person holds a start that waits for an outage

- **GIVEN** a start of a machine that waits in `retrying`
- **WHEN** a person holds the run, and later resumes it
- **THEN** the stream of the step shows the pause as `paused`, and then as `running` with the end `resume`


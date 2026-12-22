## MODIFIED Requirements

### Requirement: A refused spawn pauses the start of the machine

The module MUST pass the label gate before each spawn, and the gate `resolveReadVolume` when the host gives one (see the sandbox-read-volume spec). A refusal of either with the suspend flag MUST pause the start of the machine under the work of the consumer, and a release MUST end that pause. `acquire` MUST continue to wait, and it MUST write the pause part to the stream of the consumer. A refusal with no suspend flag MUST end the lease, and `acquire` MUST give `refused` with the reason of the host. A start that fails or throws MUST also end the lease, and `acquire` MUST give `failed`.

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

### Requirement: The module answers whether a sandbox still lives

`hasLiveSandbox` MUST answer for an analysis or for an index root, or for one lease of either, whether a machine can still exist: a machine that starts, a machine that runs, or a machine that the backend still has. It MUST NOT give `false` while such a machine exists. The core runtime MUST give the answer to a host.

#### Scenario: The old sandbox of a step is gone

- **GIVEN** a lease whose machine went away at an idle removal, and a backend that has no machine of the lease
- **WHEN** a consumer asks for the lease key
- **THEN** the answer is `false`

#### Scenario: A machine that still stops

- **GIVEN** a released lease of an analysis, whose machine the backend still has
- **WHEN** a host asks for the analysis
- **THEN** the answer is `true`, and it is `false` after the backend has no machine of the analysis

#### Scenario: A sandbox of another analysis

- **GIVEN** a live machine of a different analysis only
- **WHEN** a host asks for the analysis
- **THEN** the answer is `false`

#### Scenario: A sandbox of an index root

- **GIVEN** a live machine of the profile of the index root `ir1`
- **WHEN** a host asks for the index root `ir1`, and then for the index root `ir2`
- **THEN** the answer is `true` for `ir1` and `false` for `ir2`, and it is `false` for `ir1` after the backend has no machine of it

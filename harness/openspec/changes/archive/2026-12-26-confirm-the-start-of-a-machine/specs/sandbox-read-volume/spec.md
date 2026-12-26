## ADDED Requirements

### Requirement: The host can end the start of a machine

The sandbox part of `assembleCoreRuntime` MUST take an optional gate `confirmStart`, with the same input as `resolveReadVolume`. While a machine starts on Kubernetes, the harness MUST ask it at once and then each 2 seconds, until the machine runs. A failure MUST end the start: the harness MUST remove the machine, and the start MUST end as at the same failure of `resolveReadVolume`. The harness MUST NOT ask the gate about a machine that runs. A gate that is absent MUST change nothing.

#### Scenario: A refusal during the start

- **GIVEN** a machine that does not run yet, and a gate that gives `err({ reason: "r", suspend: false })`
- **WHEN** a step acquires a sandbox
- **THEN** `acquire` gives `refused` with the reason `r`, and the machine is removed

#### Scenario: The interval of the question

- **GIVEN** a machine that does not run, and a gate that gives `ok`, `ok`, and then a failure
- **WHEN** the harness waits for the machine
- **THEN** the wait ends 4 seconds after its start

#### Scenario: An outage during the start

- **GIVEN** a gate that gives `err({ reason: "r", suspend: false, transient: true })` and then `ok`
- **WHEN** a step acquires a sandbox
- **THEN** the machine goes, the start waits for the end of the outage, and a machine of the same name starts

#### Scenario: A machine that is being deleted

- **GIVEN** a start that finds a machine of its own name with a deletion time
- **WHEN** the backend makes the machine
- **THEN** it waits until the old machine is gone, and it makes a new one

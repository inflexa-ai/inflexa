## MODIFIED Requirements

### Requirement: A host can give the volume of the read-only trees of a machine

The sandbox part of `assembleCoreRuntime` MUST take an optional gate `resolveReadVolume`. The harness MUST call it in the step that spawns a machine, before it asks the backend for the machine, with the spawn session, the lease key, and the name of the machine. A rerun of that step MUST call it again with the same key and the same name. When the gate is absent, the trees of a machine MUST come from the session volume.

#### Scenario: The gate gets the machine

- **GIVEN** a runtime with `resolveReadVolume`
- **WHEN** a step acquires a sandbox
- **THEN** the gate gets the session of the step, its lease key, and the name of the machine that the backend then makes

#### Scenario: A host stops during the spawn

- **GIVEN** a spawn step that called the gate, and a host that stops before the step ends
- **WHEN** the engine runs the step again
- **THEN** the gate gets the same lease key and the same machine name

#### Scenario: A refusal with the suspend flag

- **GIVEN** a gate that gives `err({ reason: "r", suspend: true })` and then `ok`
- **WHEN** a step of a run acquires a sandbox
- **THEN** the start of the machine pauses under the run, and after a resume the gate gets a call again and the machine starts

#### Scenario: A refusal with no suspend flag

- **GIVEN** a gate that gives `err({ reason: "r", suspend: false })`
- **WHEN** a step acquires a sandbox
- **THEN** `acquire` gives `refused` with the reason `r`, and the backend makes no machine

#### Scenario: A transient refusal

- **GIVEN** a gate that gives `err({ reason: "r", suspend: false, transient: true })` and then `ok`
- **WHEN** a step of a run acquires a sandbox
- **THEN** the start of the machine waits in `retrying` with the cause `host`, and after the timer the gate gets a call again and the machine starts

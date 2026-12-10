## MODIFIED Requirements

### Requirement: A settings change starts a boot attempt

After `PATCH /api/v1/settings` saves its change, the server MUST start a boot attempt. A patch of `runtime` or `postgres` MUST answer 409 `conflict` while an engine selection or a Postgres job runs. A patch of `runtime`, `postgres`, or `embedding` MUST answer 409 `conflict` while the phase is `starting`, because the boot reads the engine selection, the Postgres settings, and the embedding backend. A refused patch MUST write no config. The attempt does nothing in `starting` and in `ready`. Thus the embedding step of the setup, and each other settings fix of a failed boot, boots the server with no restart of the process.

#### Scenario: The built-in local embedder finishes the setup

- **GIVEN** a server in `setup_required` with only `embedding` missing
- **WHEN** a client sends `PATCH /api/v1/settings` with the mode `local` and the `builtinModelPath` of the settings
- **THEN** the server answers 200, and it starts a boot attempt that reads the gate again
- **AND** the `embedder` step of the boot acquires the built-in model when it is not on disk

#### Scenario: A settings change after ready

- **GIVEN** a server in the phase `ready`
- **WHEN** a client sends `PATCH /api/v1/settings`
- **THEN** the server saves the change, and no boot attempt starts

#### Scenario: A change of a setting that the boot reads, while the server boots

- **GIVEN** a server in the phase `starting`
- **WHEN** a client sends `PATCH /api/v1/settings` with `runtime`, with `postgres`, or with `embedding`
- **THEN** the server answers 409 `conflict`, and the config does not change

#### Scenario: A boot that starts during the host lookup

- **GIVEN** a server in the phase `setup_required`
- **WHEN** a client sends `PATCH /api/v1/settings` with an `api-key` base URL, and a boot attempt starts during the lookup of the host
- **THEN** the server answers 409 `conflict`, and the config does not change

#### Scenario: Telemetry while the server boots

- **GIVEN** a server in the phase `starting`
- **WHEN** a client sends `PATCH /api/v1/settings` with only `telemetry`
- **THEN** the server answers 200 and saves the change

#### Scenario: An engine change after the boot ends

- **GIVEN** a server in the phase `failed` or `ready`
- **WHEN** a client sends `PATCH /api/v1/settings` with `runtime`
- **THEN** the server answers 200 and saves the selection

## ADDED Requirements

### Requirement: An agent model change waits for the end of the boot

`PUT /api/v1/agents/:role` MUST answer 409 `conflict` while the phase is `starting`, because the boot reads `models.agents` and `models.efforts` one time. A refused request MUST write no config. The route MUST read the phase after its model check, because a boot can start during the check. A route that changes a setting that the boot does not read MUST NOT refuse in `starting`: `PUT /api/v1/catalog/roles/:role` saves the choice, because the agent catalog reads `roles` at each use.

#### Scenario: An agent model change while the server boots

- **GIVEN** a server in the phase `starting`
- **WHEN** a client sends `PUT /api/v1/agents/:role` with a model and an effort
- **THEN** the server answers 409 `conflict`, and the config does not change

#### Scenario: A boot that starts during the model check

- **GIVEN** a server in the phase `setup_required`
- **WHEN** a client sends `PUT /api/v1/agents/:role`, and a boot attempt starts during the model check
- **THEN** the server answers 409 `conflict`, and the config does not change

#### Scenario: A role choice while the server boots

- **GIVEN** a server in the phase `starting`
- **WHEN** a person runs `inflexa agent use <id>` or `inflexa agent clone <id> <new-id> --use`
- **THEN** the command makes the agent the active agent of its role

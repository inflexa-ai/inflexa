## MODIFIED Requirements

### Requirement: A settings change starts a boot attempt

After `PATCH /api/v1/settings` saves its change, the server MUST start a boot attempt. A patch of `runtime` or `postgres` MUST answer 409 `conflict` while an engine selection or a Postgres job runs, and while the phase is `starting`, because the boot reads the engine selection and the Postgres settings. A refused patch MUST write no config. The attempt does nothing in `starting` and in `ready`. Thus the embedding step of the setup, and each other settings fix of a failed boot, boots the server with no restart of the process.

#### Scenario: The built-in local embedder finishes the setup

- **GIVEN** a server in `setup_required` with only `embedding` missing
- **WHEN** a client sends `PATCH /api/v1/settings` with the mode `local` and the `builtinModelPath` of the settings
- **THEN** the server answers 200, and it starts a boot attempt that reads the gate again
- **AND** the `embedder` step of the boot acquires the built-in model when it is not on disk

#### Scenario: A settings change after ready

- **GIVEN** a server in the phase `ready`
- **WHEN** a client sends `PATCH /api/v1/settings`
- **THEN** the server saves the change, and no boot attempt starts

#### Scenario: An engine change while the server boots

- **GIVEN** a server in the phase `starting`
- **WHEN** a client sends `PATCH /api/v1/settings` with `runtime` or with `postgres`
- **THEN** the server answers 409 `conflict`, and the config does not change

#### Scenario: A boot that starts during the host lookup

- **GIVEN** a server in the phase `setup_required`
- **WHEN** a client sends `PATCH /api/v1/settings` with `runtime` and an `api-key` base URL, and a boot attempt starts during the lookup of the host
- **THEN** the server answers 409 `conflict`, and the config does not change

#### Scenario: Telemetry while the server boots

- **GIVEN** a server in the phase `starting`
- **WHEN** a client sends `PATCH /api/v1/settings` with only `telemetry`
- **THEN** the server answers 200 and saves the change

#### Scenario: An engine change after the boot ends

- **GIVEN** a server in the phase `failed` or `ready`
- **WHEN** a client sends `PATCH /api/v1/settings` with `runtime`
- **THEN** the server answers 200 and saves the selection

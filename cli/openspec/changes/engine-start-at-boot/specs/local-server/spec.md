## MODIFIED Requirements

### Requirement: The runtime boots behind the routes

The server MUST start the boot of the harness runtime after it binds its port and writes the discovery file. The boot MUST make the containers, the proxy, and the embedder ready, and then boot the runtime with no analysis. The runtime MUST resolve the farm inventory of each analysis from the session of each call.

`GET /api/v1/server` MUST give the phase (`setup_required`, `starting`, `ready`, or `failed`), the versions, and the start time. It MUST add the model connection in the phase `ready`, and the boot error in the phase `failed`. A route that needs the runtime MUST give 503 `unavailable`, with the phase in `details.phase`, until the phase is `ready`. A route that needs only SQLite or the disk MUST work in each phase. `POST /api/v1/server/boot` MUST start the boot again after `setup_required` or `failed`, and answer 202. It MUST do nothing while a boot runs or after a boot succeeded. A runtime that is `ready` never boots again in the same process.

`POST /api/v1/server/boot` MUST take an optional body with `startEngine`, a boolean. A request with no body is `{}`. With `startEngine` true, the attempt starts the selected engine when it does not run (`container-runtime`). Only Inflexa Pro sends it. The server start, the setup routes, the TUI, and `inflexa up` start an attempt with no start request. A start request that comes while an attempt runs MUST join that attempt and start no engine. A body that is not JSON MUST give 400 `invalid_json`, and a field that is not valid MUST give 400 `validation_error`. Each one starts no attempt.

The message of the 503 `unavailable` MUST name the phase. In the phase `failed`, it MUST also give the cause and say that the server boots again after `inflexa up`.

The boot error MUST carry `code`, `message`, and `detailLines`. `code` MUST come from a closed list, which the API types own. `message` is the text for a terminal and a bug report, and its remedy can name a terminal command. A GUI writes its own text for each code, and names the app, never a command. A change of the list MUST raise `API_VERSION`. An engine error MUST also carry these fields:

- `engine`: the selected engine, `docker` or `podman`.
- `app`: the app that the boot started, or that a start request starts (`docker_desktop` or `podman_machine`). It is `null` when the boot cannot start the engine.
- `version`: the version of `app`, for a bug report. It is `null` when `app` is `null` or its version does not read.
- `waitedMs`: the time that the boot waited from the start command, or `null` when the boot started nothing.

The step `container_engine` MUST probe the selected engine, and start it for a start request when it does not run. While the start command and the wait run, the `step` MUST give `app`. The step MUST fail the boot with one of these codes:

- `engine_not_found` for an engine that is not installed.
- `engine_denied` for a socket that refuses the user.
- `engine_not_running` for an engine that the boot did not start.
- `engine_start_failed` for a start command that failed.
- `engine_start_timeout` for a started engine that did not answer within the limit.

The boot MUST NOT ask for a provider login, also in a terminal. A missing login is the setup step `connection`: the boot attempt ends in `setup_required`. A dead login MUST fail the boot with the code `sign_in_required` and the remedy `inflexa up` in a terminal. Each other fault of the containers, the proxy, and the embedder MUST fail the boot with the code `infra_unready`. A fault of the harness boot MUST keep the `type` of the harness error as its code. A boot that throws MUST fail with the code `runtime_boot_failed`.

#### Scenario: A SQLite route works while the runtime starts

- **GIVEN** a server whose phase is `starting`
- **WHEN** a client sends `GET /api/v1/analyses`
- **THEN** the server answers 200 with the list

#### Scenario: A runtime route waits for the boot

- **GIVEN** a server whose phase is `failed`
- **WHEN** a client sends `GET /api/v1/analyses/a1/runs`
- **THEN** the server answers 503 `unavailable` with `details.phase` set to `failed`, and the message names the cause and `inflexa up`

#### Scenario: A dead login fails the boot with the sign-in reason

- **GIVEN** a provider login that the provider rejects
- **WHEN** the server boots
- **THEN** no prompt appears, the phase is `failed`, and the boot error has the code `sign_in_required` and names `inflexa up`

#### Scenario: A boot again after the setup

- **GIVEN** a server in `setup_required` with only `connection` missing
- **WHEN** a provider credential file appears and a client sends `POST /api/v1/server/boot`
- **THEN** the server answers 202, the phase is `starting`, and the runtime boots with no restart of the process

#### Scenario: No second boot after ready

- **GIVEN** a server in the phase `ready`
- **WHEN** a client sends `POST /api/v1/server/boot`
- **THEN** the server answers 202 with the phase `ready`, and no boot attempt starts

#### Scenario: A boot error of the engine carries its code and its engine

- **GIVEN** Linux, and Docker as the selected engine with a daemon that does not run
- **WHEN** the server boots
- **THEN** the phase is `failed`, `failedStep` is `container_engine`, and the boot error has the code `engine_not_running`, the engine `docker`, and no app
- **AND** the message gives the remedy

#### Scenario: The start request of Inflexa Pro starts the engine

- **GIVEN** macOS, a complete setup, and Docker Desktop that does not run
- **WHEN** Inflexa Pro sends `POST /api/v1/server/boot` with `{ "startEngine": true }`
- **THEN** the step `container_engine` gives the app `docker_desktop` while Docker Desktop starts, and the boot continues to the next step

#### Scenario: A client with no start request

- **GIVEN** macOS, a complete setup, and Docker Desktop that does not run
- **WHEN** the TUI starts the server, or sends `POST /api/v1/server/boot` with no body
- **THEN** no engine starts, and the boot error has the code `engine_not_running`, the app `docker_desktop`, and the terminal hint

#### Scenario: A start request during an attempt

- **GIVEN** an attempt with no start request that runs
- **WHEN** a client sends `POST /api/v1/server/boot` with `{ "startEngine": true }`
- **THEN** the server answers 202, and the running attempt starts no engine

#### Scenario: An engine that runs

- **GIVEN** a selected engine that answers
- **WHEN** the server boots
- **THEN** the step `container_engine` starts no engine, and the boot continues to the next step

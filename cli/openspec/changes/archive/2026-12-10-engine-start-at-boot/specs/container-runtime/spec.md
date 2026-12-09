## ADDED Requirements

### Requirement: A start request starts a stopped engine on macOS

The boot of the local server MUST start the selected engine only for a start request, on macOS, when the engine is installed and does not run. A start request is `POST /api/v1/server/boot` with `startEngine` true, and only Inflexa Pro sends it. A boot with no start request MUST only probe the engine. The boot MUST NOT start an engine on a different platform, because a start there needs administrator rights. It MUST NOT start a different engine:

- Docker MUST start only as Docker Desktop, from `/Applications/Docker.app`. `DOCKER_HOST` MUST NOT be set, and the endpoint of the current context MUST be `~/.docker/run/docker.sock`.
- Podman MUST start only the machine of its default connection (`podman machine start -- <machine>`). `CONTAINER_HOST`, `CONTAINER_CONNECTION`, and `DOCKER_HOST` MUST NOT be set.

The result of the start MUST come within 120 s from the start command: the engine answers, or the start fails. The boot MUST kill a start command that runs at the limit.

An engine error MUST give the app that a start request starts (`docker_desktop` or `podman_machine`), or `null` when the boot cannot start the engine. It MUST also give the version of that app, and the time that the boot waited from the start command.

#### Scenario: Docker Desktop starts

- **GIVEN** macOS, and Docker as the selected engine with a daemon that does not run
- **AND** no `DOCKER_HOST`, the endpoint of Docker Desktop in the current context, and `/Applications/Docker.app`
- **WHEN** the server boots for a start request
- **THEN** the boot opens `/Applications/Docker.app` in the background, waits until `docker info` succeeds, and continues

#### Scenario: The Podman machine starts

- **GIVEN** macOS, Podman as the selected engine, and a default connection to a Podman machine that does not run
- **WHEN** the server boots for a start request
- **THEN** the boot runs `podman machine start` for that machine, waits until `podman info` succeeds, and continues

#### Scenario: No start request

- **GIVEN** macOS, and a selected engine that does not run and that a start request starts
- **WHEN** the server boots with no start request, for example for the TUI or an instance command
- **THEN** the boot starts nothing and fails with the code `engine_not_running`, the app that a start request starts, and the terminal hint

#### Scenario: A Docker endpoint that is not Docker Desktop

- **GIVEN** macOS, Docker as the selected engine, and a `DOCKER_HOST`, a current context whose endpoint is not the socket of Docker Desktop, or no `/Applications/Docker.app`
- **WHEN** the server boots for a start request and the daemon does not answer
- **THEN** the boot starts nothing and fails with the code `engine_not_running` and no app

#### Scenario: A Podman service that is not the machine

- **GIVEN** macOS, Podman as the selected engine, and a `CONTAINER_HOST`, a `CONTAINER_CONNECTION`, a `DOCKER_HOST`, or a default connection that is not a machine
- **WHEN** the server boots for a start request and Podman does not answer
- **THEN** the boot starts no machine and fails with the code `engine_not_running` and no app

#### Scenario: Linux

- **GIVEN** Linux, and a selected engine that does not run
- **WHEN** the server boots for a start request
- **THEN** the boot starts nothing and fails with the code `engine_not_running` and no app

#### Scenario: The engine does not answer in time

- **GIVEN** macOS, and a start of the selected engine after which the engine does not answer within 120 s
- **WHEN** the server boots for a start request
- **THEN** the boot fails at the limit with the code `engine_start_timeout`, the app, its version, and a wait of 120 s
- **AND** the message names the engine and the time limit

#### Scenario: The start command fails

- **GIVEN** macOS, and a start command of the selected engine that exits with a code that is not 0
- **WHEN** the server boots for a start request
- **THEN** the boot fails with the code `engine_start_failed`, the app, its version, and the wait, and the message gives the output of the command

## MODIFIED Requirements

### Requirement: Runtime-aware readiness check

The system SHALL verify the active runtime is installed and usable before issuing container commands, and SHALL produce error guidance specific to that runtime. A missing binary and an installed-but-not-ready runtime SHALL produce distinct, actionable messages naming the active runtime. The one exception is the start request of Inflexa Pro after a complete setup: the boot starts a selected engine that is installed and not ready, on macOS, before it reports (see "A start request starts a stopped engine on macOS").

#### Scenario: Binary not installed

- **WHEN** the active runtime's binary is not found on `PATH`
- **THEN** the system reports an actionable error naming that runtime and its install guidance, and does not proceed

#### Scenario: Installed but not ready

- **WHEN** the active runtime's binary exists but the runtime is not ready (e.g. Docker daemon down, or Podman machine not started)
- **THEN** the system reports an actionable error with runtime-specific remediation, and does not proceed

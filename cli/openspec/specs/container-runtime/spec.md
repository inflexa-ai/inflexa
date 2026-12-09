# container-runtime Specification

## Purpose
Let users choose the container backing system (Docker or Podman) that runs the CLIProxyAPI proxy, via an optional `runtime` config key. When no runtime has been chosen, the first command that needs containers detects a ready runtime (Docker preferred) and pins it to config; at setup time the selection is a preference, not a gate — `inflexa setup` proceeds with any supported runtime that is ready and persists the one it detected. A single execution wrapper resolves the active runtime's binary, surfaces runtime-aware readiness errors, and owns per-runtime command divergence (e.g. Podman's `:z` bind-mount relabel) so callers never hard-code a container binary.
## Requirements
### Requirement: Configurable container runtime

The system SHALL expose an optional `runtime` configuration key whose value is one of a fixed set of supported container runtimes (`docker`, `podman`). An absent key SHALL mean no runtime has been chosen yet — resolved at first need per the pinning requirement, never silently treated as a `docker` choice. An unrecognized persisted value SHALL be treated as unset (re-detected at next need) so corrupt config never blocks startup — but it SHALL NOT be discarded silently: when the first-need pin resolves a runtime over a discarded value, the notice SHALL name the value that was ignored, so a typo'd selection is visible instead of masquerading as a fresh choice.

#### Scenario: Unset means no selection

- **WHEN** the config file has no `runtime` key
- **THEN** no runtime is selected, and the choice is resolved and pinned by the first command that needs containers

#### Scenario: Honors an explicit selection

- **WHEN** the config file sets `runtime` to `podman`
- **THEN** the active runtime is `podman`

#### Scenario: Unrecognized value is treated as unset

- **WHEN** the config file sets `runtime` to an unsupported value (e.g. `containerd`)
- **THEN** the value is treated as no selection and startup is not blocked

#### Scenario: Discarded value is named at pin time

- **WHEN** the config file holds an unrecognized `runtime` value and the first command that needs containers pins a detected runtime
- **THEN** the pin notice names the ignored value alongside the runtime being pinned

### Requirement: Single execution wrapper for container commands

The system SHALL route every container invocation through a single execution wrapper rather than spawning a hard-coded binary. The wrapper SHALL resolve the binary from the active runtime, and the shared spawn mechanics (output-capturing and stdio-inheriting variants) SHALL be identical across runtimes. No module outside the wrapper SHALL reference a container binary name directly.

#### Scenario: Commands use the configured binary

- **WHEN** the active runtime is `podman` and a container command is issued
- **THEN** the wrapper spawns the `podman` binary with the given arguments

#### Scenario: Capture and inherit variants exist

- **WHEN** a caller needs the command's captured stdout/stderr/exit code, or needs to inherit the terminal for interactive/progress output
- **THEN** the wrapper provides both variants and both target the active runtime's binary

### Requirement: Runtime-aware readiness check

The system SHALL verify the active runtime is installed and usable before issuing container commands, and SHALL produce error guidance specific to that runtime. A missing binary and an installed-but-not-ready runtime SHALL produce distinct, actionable messages naming the active runtime. The one exception is the start request of Inflexa Pro after a complete setup: the boot starts a selected engine that is installed and not ready, on macOS, before it reports (see "A start request starts a stopped engine on macOS").

#### Scenario: Binary not installed

- **WHEN** the active runtime's binary is not found on `PATH`
- **THEN** the system reports an actionable error naming that runtime and its install guidance, and does not proceed

#### Scenario: Installed but not ready

- **WHEN** the active runtime's binary exists but the runtime is not ready (e.g. Docker daemon down, or Podman machine not started)
- **THEN** the system reports an actionable error with runtime-specific remediation, and does not proceed

### Requirement: First need detects and pins the runtime

When no runtime is selected, a command that requires a container runtime SHALL probe the supported runtimes in registry order (`docker` first), proceed with the first one that is installed and ready, persist it to the `runtime` config key, and inform the user of the choice. Pinning (rather than re-detecting on every invocation) keeps later runs on the runtime that owns the provisioned state — a floating resolution would abandon a Podman-provisioned stack the moment Docker reappears and re-provision a colliding one. If persisting fails, the command SHALL abort rather than continue unpinned, because later steps resolve the runtime from config and an unpersisted detection could split one run across two runtimes. When no supported runtime is ready, the command SHALL fail with an error aggregating each runtime's specific guidance (missing-binary vs installed-but-not-ready, per runtime). An explicit selection SHALL remain a hard gate outside `inflexa setup`: it is probed alone and never silently switched — and because `inflexa setup` is the one sanctioned way out of a dead selection, the hard-gate failure SHALL name it as the path to switch runtimes. Read-only diagnostics (e.g. `inflexa sandbox status`) SHALL resolve a ready runtime for inspection without persisting anything.

#### Scenario: No selection, Docker stopped, Podman ready

- **WHEN** no runtime is selected, the Docker daemon is not running, and Podman is installed and ready
- **THEN** the command proceeds with Podman, informs the user, and persists `runtime: podman`

#### Scenario: No selection, both runtimes ready

- **WHEN** no runtime is selected and both Docker and Podman are ready
- **THEN** the command proceeds with Docker (registry order) and persists `runtime: docker`

#### Scenario: Explicit selection stays a hard gate

- **WHEN** the config selects `docker`, the Docker daemon is not running, and Podman is ready
- **THEN** a non-setup command fails with Docker's remediation guidance, the config is unchanged, and the error names `inflexa setup` as the way to switch runtimes

#### Scenario: Read-only status does not pin

- **WHEN** `inflexa sandbox status` runs with no runtime selected
- **THEN** presence is reported against a detected ready runtime (or as unknown when none is), and the `runtime` config key is not written

### Requirement: Setup falls back to any ready runtime

`inflexa setup` SHALL NOT require the selected runtime specifically. When a runtime is selected it SHALL be probed first, then the remaining supported runtimes in registry order (when none is selected, registry order alone applies); setup SHALL proceed with the first runtime that is installed and ready, and probing SHALL stop there. When the chosen runtime differs from the selection — or none was selected — setup SHALL inform the user and persist the choice to the `runtime` config key before any container work, so both the remainder of the setup run and later launches target the runtime that provisioned the stack; if persisting fails, setup SHALL abort rather than continue with a runtime later steps will not resolve. Only when no supported runtime is ready SHALL setup fail, and the error SHALL aggregate each runtime's specific guidance. Setup is the ONE entry point that may switch away from an explicit selection — everywhere else an explicit selection is a hard gate (see the pinning requirement).

An explicit runtime ANSWER (`--runtime docker|podman`; file `runtime`) SHALL instead be a hard gate within setup itself: the answered runtime is probed alone, is never switched away from, and a not-ready answered runtime fails setup with that runtime's specific guidance — an answer is provisioning intent, and silently falling back would let one fleet member provision a heterogeneous stack. On success the answer is persisted to the `runtime` config key exactly as a detected choice is. The fallback behavior above applies ONLY when no runtime answer is given.

#### Scenario: Selected runtime down, another runtime ready

- **WHEN** the `runtime` config is `docker`, the Docker daemon is not running, and Podman is installed and ready
- **THEN** setup proceeds with Podman, informs the user of the switch, and persists `runtime: podman`

#### Scenario: Selected runtime ready

- **WHEN** the selected runtime is installed and ready
- **THEN** setup uses it, the `runtime` config key is unchanged, and no other runtime is probed

#### Scenario: No selection at setup

- **WHEN** no runtime is selected and at least one supported runtime is ready
- **THEN** setup proceeds with the first ready runtime in registry order, informs the user, and persists it

#### Scenario: No runtime usable

- **WHEN** no supported runtime is installed and ready
- **THEN** setup fails with an error that aggregates each runtime's specific guidance, and performs no container work

#### Scenario: An answered runtime is a hard gate

- **WHEN** setup runs with `--runtime docker` while the Docker daemon is not running and Podman is ready
- **THEN** setup fails with Docker's specific guidance and does NOT fall back to Podman

#### Scenario: An answered runtime is persisted on success

- **WHEN** `setup --yes --runtime podman` runs and Podman is ready
- **THEN** setup proceeds with Podman and persists `runtime: podman`

### Requirement: Per-runtime command divergence

The system SHALL allow each runtime to diverge from the common command form where the runtimes are not interchangeable, expressed through the runtime descriptor rather than scattered conditionals at call sites. Bind-mount arguments SHALL be built per runtime: Podman SHALL append the `:z` shared SELinux relabel suffix; Docker SHALL use the bare `host:container` form.

#### Scenario: Podman bind mounts are relabeled

- **WHEN** the active runtime is `podman` and a bind mount is built
- **THEN** the mount argument is `host:container:z`

#### Scenario: Docker bind mounts are unmodified

- **WHEN** the active runtime is `docker` and a bind mount is built
- **THEN** the mount argument is `host:container`

### Requirement: Per-runtime sandbox-engine socket resolution

The runtime descriptor surface SHALL resolve the Docker-API socket the embedded
harness dials for sandbox containers, per runtime and per platform, through the
descriptor rather than call-site conditionals. Docker SHALL obey the order of
the Docker CLI. A `DOCKER_HOST` wins over the current context. A `DOCKER_HOST`
that is not a unix socket SHALL resolve to no socket, and dockerode reads that
`DOCKER_HOST`. With no `DOCKER_HOST`, Docker SHALL resolve the unix socket of
the current context (`docker context inspect`), gated on the path existing.
Each other case SHALL resolve to no socket, and dockerode keeps its default
resolution. Thus Colima and rootless Docker work. Podman SHALL resolve the Docker-compat socket: on macOS via
`podman machine inspect --format '{{.ConnectionInfo.PodmanSocket.Path}}'`; on
Linux via `podman info --format '{{.Host.RemoteSocket.Path}}'` gated on the
returned path existing, because a reachable podman CLI does not imply a
listening REST socket. Resolution SHALL run at each boot and SHALL NOT be
persisted — the macOS socket lives under `$TMPDIR` and moves across machine
restarts. A failed resolution SHALL return a runtime-specific actionable error
(`podman machine start` on macOS; `systemctl --user enable --now podman.socket`
on Linux). The probe SHALL be injectable for tests, mirroring `ensureReady`.

#### Scenario: Docker resolves the socket of the current context

- **WHEN** the pinned runtime is `docker`, no `DOCKER_HOST` is set, and the current context is Colima
- **THEN** the unix socket of the Colima context is returned as the engine socket

#### Scenario: Docker with a remote DOCKER_HOST

- **WHEN** the pinned runtime is `docker` and `DOCKER_HOST` is a `tcp://` address
- **THEN** no socket path is returned and the harness client uses dockerode's default resolution

#### Scenario: Podman on macOS resolves the machine's compat socket

- **WHEN** the pinned runtime is `podman` on macOS with a running machine
- **THEN** the machine's `ConnectionInfo.PodmanSocket.Path` is returned as the engine socket

#### Scenario: Podman on Linux requires the REST socket to exist

- **WHEN** the pinned runtime is `podman` on Linux and `podman info` reports a socket path that does not exist on disk
- **THEN** resolution fails with a message hinting `systemctl --user enable --now podman.socket`

#### Scenario: Stopped podman machine is an actionable failure

- **WHEN** the pinned runtime is `podman` on macOS and the machine is not running
- **THEN** resolution fails with a message hinting `podman machine start`

### Requirement: Runtime selection in settings

The settings TUI SHALL present the container runtime as a selectable option (a radio-style group with one entry per supported runtime), persist the selection to config, and visually mark the active runtime.

#### Scenario: Selecting a runtime persists it

- **WHEN** the user selects `podman` in settings and saves
- **THEN** the `runtime` key is written to config as `podman` and is the active runtime on the next run

#### Scenario: Active runtime is marked

- **WHEN** the settings screen is shown
- **THEN** the currently active runtime is visually indicated among the options

#### Scenario: No selection shows no marked runtime

- **WHEN** the settings screen is shown and no runtime has been chosen or pinned yet
- **THEN** no runtime option is marked as active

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

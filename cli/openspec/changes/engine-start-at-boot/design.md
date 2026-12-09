# Design

## Context

The boot of the local server reads the setup gate first (`server/boot.ts`). It runs its boot steps only when no setup step is missing. Thus the boot steps run only in case 2 of the proposal, and a start in the step `container_engine` cannot occur in case 1.

The person can open Inflexa Pro, the TUI, or an instance command after a complete setup. The user decided that only Inflexa Pro starts the engine. The TUI and the instance commands report `engine_not_running` with the terminal hint.

Today `ensureProxyReady` (`modules/infra/setup.ts`) starts the step `container_engine` and calls `ensureRuntime`. `resolveRuntime` (`lib/config.ts`) wraps the `EngineNotReadyError` of `ensureReady` in a plain `ContainerRuntimeError`, thus the fault of the engine is lost, and the boot maps each engine fault to `infra_unready`. `inflexa up` calls `ensureRuntime`, and then `ensureProxyReady` calls it again.

`src/api/` is the wire contract that a client imports. A client must not import `src/modules/`, thus the code list cannot come from the type of the harness boot error.

## Goals / Non-Goals

**Goals:**

- Start the selected engine for the start request of Inflexa Pro after a complete setup, on macOS, within a time limit.
- Give each boot error a code from a closed list, and the engine for an engine error.
- Give Inflexa Pro the app that starts (frame 7a), and the details of a failed start for a bug report (frames 7b and 7c).

**Non-Goals:**

- The engine step of the setup wizard, and `inflexa setup`.
- A start on Linux or Windows.
- A start for the TUI, an instance command, or `inflexa up`. The CLI keeps its terminal text.
- The commit of Inflexa and the version of macOS in the details of frame 7c. The issue comment lists the code, the engine and its version, and the wait. `GET /api/v1/server` gives the version of Inflexa, but no commit and no host. The client of Inflexa Pro (himmel#357) decides if it needs them from the server.

## Decisions

### Only a start request starts the engine

`POST /api/v1/server/boot` takes an optional body `{ startEngine?: boolean }`. `ServerBoot.start(request)` gives `startEngine` to the boot of its attempt. Each other caller starts an attempt with no request: the start of the server, the setup routes, the machine route, the TUI, and `inflexa up`. Then the step only probes the engine.

The first attempt of a server starts at its start, before Inflexa Pro loads, and it has no start request. Thus Inflexa Pro reads `engine_not_running` with an `app`, and sends the start request. A request that comes while an attempt runs joins that attempt and starts nothing, as each other boot request does. Inflexa Pro sends it again after `failed`. With a start request, the attempt cannot end in `engine_not_running` with an `app`, thus the request does not loop.

Alternative: a separate route that starts the engine. It is a second way to start an attempt, and it must have its own gate and its own join rule. Rejected.

### The server boot owns the step `container_engine`

`bootServerRuntime` starts the step, reads the selected runtime, and calls `readyEngine`. Then it gives the ready runtime to `ensureProxyReady(rt, mode, opts)`. `inflexa up` gives the runtime of its own `ensureRuntime` call, thus it probes the engine one time.

Alternative: an option in `ProxyReadyOpts` that lets `ensureProxyReady` start the engine. It keeps the double probe of `inflexa up`, and it puts a server concern in a function that the CLI shares. Rejected.

The boot reads `selectedRuntime()`, not `ensureRuntime()`. The gate already requires a selection, and the boot must not detect and pin a different engine. A selection that disappears between the gate and the step fails with `infra_unready`.

### `readyEngine` in `lib/container.ts`

`readyEngine(rt, request, opts)` probes with `ensureReady`. An engine that answers needs nothing. An engine that is not installed, or a socket that refuses the user, fails at once with its fault. For an engine that does not run, `engineStarter` gives the app and its command, or `null` when the boot must not start it:

- On a platform that is not `darwin`: no start. A start there needs administrator rights (`systemctl start docker`), or rootless Podman has no machine.
- Podman on `darwin`: `podman machine start -- <machine>` (`podman_machine`), only when `CONTAINER_HOST`, `CONTAINER_CONNECTION`, and `DOCKER_HOST` are not set. Each one points Podman, or the tools of Inflexa, at a different service. The machine is the one that `podman machine list --format json` marks `Default`. Podman marks a machine only when the default connection is the rootless connection of that machine, thus a default connection to a remote service starts nothing. A rootful machine (default connection `<machine>-root`) also starts nothing, because the code reads only the `Default` mark of Podman and does not name a machine from a connection name.
- Docker on `darwin`: `/usr/bin/open -g /Applications/Docker.app` (`docker_desktop`), only when `DOCKER_HOST` is not set, the endpoint of the current context (`docker context inspect`) is `unix://<home>/.docker/run/docker.sock`, and the bundle exists. A context name does not prove its endpoint: a person can point a context named `desktop-linux` at a remote engine. The `default` context, OrbStack, Colima, and Rancher Desktop have other endpoints, and a start of Docker Desktop can change the current context. Thus the boot starts nothing for them. The path, not the name `Docker`, selects the bundle, because a lookup by name through LaunchServices can find a different bundle of that name.

With no start request, the result is `not_running` with the app. With a start request, `request.onStart(app)` runs, and the start command starts.

The first probe, the endpoint lookup, and the version read each have the query limit of 30 s (`ENGINE_QUERY_TIMEOUT_MS`). The start command and the wait until the probe succeeds run inside one `withinDeadline` of 120 s (`ENGINE_START_LIMIT_MS`), which starts when the start command starts. The wait probes each 2 s. After the deadline, a flag stops the loop at its next turn. The runner kills the start command at the same limit. A killed command gives `CAPTURE_TIMEOUT_CODE`, which reads as `start_timeout`, thus the result does not depend on the order of the kill and the deadline. A cold start of Docker Desktop takes 20 s to 60 s on a recent Mac, thus 120 s leaves a margin and does not hold the boot for an unbounded time.

`EngineStartOpts` gives each effect, as `EngineSocketProbes` does for the socket. The tests give each one:

- `platform`, and `vars` (`DOCKER_HOST`, `CONTAINER_HOST`, and `CONTAINER_CONNECTION`, which `lib/env.ts` reads)
- `homeDir`, and `exists` for the bundle of Docker Desktop
- `run`, the command runner, which kills a command at its limit
- `probe`, `pause` (the wait between probes), `now` (the clock of the wait), and `limitMs`

The error is `{ type: EngineFault | "start_failed" | "start_timeout"; message; app; version; waitedMs }`. `EngineFault` stays as it is, because the setup status gives it to the GUI.

### The app, its version, and the wait

An engine error carries `app`: the app that the boot started, or that a start request starts. It is `null` when the boot cannot start the engine. Thus Inflexa Pro knows if a start request helps, and the name of the app for its text. A separate `startable` flag would say the same thing two times. `engine` stays the id, because the issue fixes it for the client of Inflexa Pro.

`version` is the version of the app: `CFBundleShortVersionString` of the bundle of Docker Desktop (`plutil`), or the last word of `podman --version`. The boot reads it one time for each engine that has an app, before a start command, thus a failed start gives its result at the limit. `waitedMs` is the time from the start command, and the limit for a timeout.

The running step `container_engine` carries `app` while the start command and the wait run. The callback `onEngineStart` of `BootProgressOpts` sets it, as `onPullProgress` sets the `progress` of `images`.

### The code list lives in `api/server.ts`

`BootErrorCode` is a union type in `api/server.ts`: `EngineBootErrorCode` and `OtherBootErrorCode`. `ServerBootError` is a union too, thus an engine code always carries `engine`, `app`, `version`, and `waitedMs`, and no other code does. `fromHarnessBootError` in `server/boot.ts` assigns each `HarnessBootError["type"]` to `OtherBootErrorCode`. Thus a new harness error type that the list does not have breaks the build. The engine faults map to their codes through a `Record` that `satisfies` the engine codes. The field `reason` becomes `code`, with no alias, because `API_VERSION` 5 makes a client of version 4 refuse the server.

The engine codes are:

- `engine_not_found` for `not_installed`
- `engine_denied` for `denied`
- `engine_not_running` for `not_running`, when the boot starts nothing
- `engine_start_failed` for `start_failed`, a start command that failed
- `engine_start_timeout` for `start_timeout`, a started engine that did not answer within the limit

The text of `message` stays the text of today, with the line that names `inflexa setup` to switch the runtime. It names terminal commands, and the TUI and the bug report use it. The GUI writes its own text for each code.

### Postgres counts as done only after a run of its steps succeeds

The Postgres steps write the compose file first, and then pull the images, start the containers, and make the database. Thus a compose file alone does not prove a finished setup. `provisionPostgresStack` writes a marker file for its run in the folder `postgresPendingDir` before it writes the compose file. `postgresSetupFinished` is true when the compose file exists and the folder holds no marker. A folder that does not read keeps the setup not complete. The setup gate and `postgres.provisioned` read it.

- The folder is a stack path of `lib/env.ts` (`postgres-pending`, `postgres-pending-dev`), thus a dev run does not make the production setup incomplete.
- The name of a marker is the UUIDv7 of its run, which sorts by the start time. A run that succeeds removes its marker and each marker of an earlier run, because its steps repair what an earlier run left. Thus the newest run decides.
- A run never removes the marker of a later run. Thus an earlier run that succeeds keeps the setup not complete while a later run runs or after it failed. No run reads a marker of a different run, thus two processes do not race on one file.
- The run reads the compose file guard (`composeFileConflict`) before it writes the marker. A marker of a refused run would make the setup of the stack that owns the data root incomplete.
- Only a run of the Postgres steps removes a marker: `inflexa setup`, and the Postgres route of the server. `inflexa up` and the boot write the compose file and start the containers, but they do not remove a marker.

A marker of a run that started, not of a run that finished, keeps each installation that finished before this change complete, with no migration. A process that stops during a run also leaves the marker.

## Risks / Trade-offs

- [Docker Desktop shows its first-run dialogs after an update, and the engine does not answer in 120 s] → The boot fails with `engine_start_timeout`. Inflexa Pro offers a new start request, and the probe then finds the running engine.
- [A Docker Desktop that a person reaches through the `default` context, or a Docker Desktop outside `/Applications`] → The boot starts nothing and fails with `engine_not_running` and no app, as before this change. A new install uses the context `desktop-linux` and `/Applications`.
- [Docker Desktop asks for an administrator password at its start, after an update that changes its privileged helper] → Inflexa cannot see this before the start. Docker Desktop asks in its own window, Inflexa gives no rights, and the boot fails at the limit with `engine_start_timeout` when nobody answers.
- [A wall clock that goes back, or two runs of different processes in one millisecond] → A later run can get an earlier name. A run that succeeds then removes the marker of the later run, and the setup counts as finished if the later run fails.
- [A file in the marker folder that no run wrote, for example `.DS_Store`] → It is not a marker: the gate and the removal read only names of the UUIDv7 form.
- [The start of a Podman machine has no proof on a real machine, because no Podman is on the Mac of the manual run] → The fields of `podman machine list --format json` and the rule of `Default` come from the source of Podman on its main branch. A release with a different rule can mark a different machine, or no machine. A list that does not parse, or that marks no machine, starts nothing. These behaviors depend on the real `podman machine start`:
  - The runner reads the output pipes to their end. The helpers of the machine (`gvproxy`, `vfkit`) get the null device as output in the source of Podman, except at the debug log level. A helper that keeps a pipe open would hold the result until the limit.
  - The kill at the limit is `SIGKILL`, which gives Podman no chance to clean the state of a machine that starts.
  - A start request after a timeout runs `podman machine start` on a machine that starts, which exits with an error, thus `engine_start_failed`.
- [A `PATCH /api/v1/settings` of `runtime` during the step `container_engine` does not start a new attempt] → The boot continues on the engine that it read. The race existed before this change, with a window of one probe, and the start makes the window longer. The engine route of the setup refuses a selection in the phase `starting`. A fix of the settings route is outside this change.
- [Other specs say "the reason `sign_in_required`"] → The word is prose for the code. Only the `local-server` requirement "The runtime boots behind the routes" owns the wire field. The other `local-server` requirements ("The boot pulls the missing images through the engine API", "inflexa up signs in and boots a failed server again") keep "the reason" as the same prose, because this change does not modify them.

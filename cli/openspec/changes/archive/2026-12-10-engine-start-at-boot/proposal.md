# Proposal

## Why

A person shuts down the computer, and opens Inflexa Pro the next day. Docker does not run, and the boot fails with terminal text ("Start Docker (Docker Desktop, or `sudo systemctl start docker`) and re-run"), which Inflexa Pro shows as it is. The setup is complete, thus Inflexa knows the engine that the person selected, and it can start that engine itself. The GUI also needs a code for each boot error, to write its own text (issue #993).

## What Changes

- Inflexa Pro sends a start request (`POST /api/v1/server/boot` with `startEngine` true). For that request only, the boot starts the selected container engine when it does not run, on macOS, with a time limit. The boot runs only after the setup gate passes, thus only a complete setup starts an engine. A setup that is not complete keeps "installed but not started", and starts nothing.
- The TUI and the instance commands send no start request. They get `engine_not_running` with the terminal hint.
- Docker Desktop starts only when the Docker endpoint is the one of Docker Desktop. The Podman machine starts with `podman machine start`, only when the default connection is that machine and no variable points Podman at a different service. On Linux, a start needs administrator rights, thus the boot starts nothing and fails with a code.
- **BREAKING**: the boot error of `GET /api/v1/server` and of `inflexa server status --json` replaces the free `reason` string with `code`, from a closed list. An engine error also carries `engine` (`docker` or `podman`), the `app` that a start request starts, its `version`, and `waitedMs`. While the engine starts, the step `container_engine` gives the `app`. `API_VERSION` goes from 4 to 5.
- A run of the Postgres steps that did not finish keeps the setup not complete, thus it starts no engine.
- `ensureProxyReady` takes the ready runtime from its caller. The server boot owns the step `container_engine`, and `inflexa up` probes the engine one time, not two times.
- The CLI keeps its terminal text, and `inflexa up` starts no engine.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `local-server`: the start request, the app of the step `container_engine`, and the boot error with a code from a closed list, the engine, the app, its version, and the wait.
- `server-setup`: a selected engine that does not run starts for a start request, a start that fails gives an engine code, not `infra_unready`, and Postgres steps that did not finish keep `postgres` missing.
- `container-runtime`: the start of a stopped engine on macOS for a start request, and when no start occurs.

## Impact

- `cli/src/api/server.ts`: the boot error type, the code list, the start request, the step `container_engine`, and `API_VERSION`.
- `cli/src/server/boot.ts` and `cli/src/server/routes/server.ts`: the start request, the engine step, and the code of each fault.
- `cli/src/lib/container.ts`: the start of a stopped engine, its app, and its version.
- `cli/src/lib/env.ts` and `cli/src/modules/infra/setup.ts`: the marker of Postgres steps that did not finish.
- `cli/src/modules/infra/setup.ts` (`ensureProxyReady`) and `cli/src/modules/infra/lifecycle.ts`: the runtime comes from the caller.
- `cli/src/tui/hooks/boot.ts`: reads `code`.
- The client of Inflexa Pro (himmel) reads `code`, `engine`, `app`, `version`, and `waitedMs`, sends the start request, and refuses a server of an API version that is not its own.

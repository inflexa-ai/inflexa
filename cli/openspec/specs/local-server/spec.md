# local-server Specification

## Purpose

The local server of the CLI: one process for each data home and each build channel that holds the harness runtime and the local stores. This spec gives its lifecycle (the bind, the discovery file, the start by a client, the stop), the `server` commands, the import rule of a client, and the conventions of its HTTP API. The TUI, the instance commands, and a later GUI are its clients.

## Requirements

### Requirement: One local server holds the runtime and the local stores

Each data home MUST have one server process for each build channel. One OS user has one data home, unless a build gets a different data home from `XDG_DATA_HOME`. That process MUST hold the harness runtime, the SQLite database, the provenance recorder, and the package store work. The TUI, each `instance` command, and a later GUI MUST be clients of its HTTP API under `/api/v1`. A client MUST NOT boot the harness runtime, and it MUST NOT open the SQLite database. The one exception is the dev `run --plan`, which boots its own runtime. The runtime lock refuses it while a server runs.

The server MUST give no guarantee that the harness and Cortex do not give together. Thus it adds a coordination item only when the harness does not enforce it and a client breaks without it.

The server MUST read the source paths and the anchor markers off the event loop, so a folder on a hung mount stops only its own request.

#### Scenario: Two clients see one state

- **GIVEN** a TUI that is open on an analysis
- **WHEN** a different terminal runs `inflexa project new p1`
- **THEN** the TUI reads the new project at its next read, because both clients use the same server

#### Scenario: A client opens no runtime

- **WHEN** the TUI starts on an analysis
- **THEN** it reads the boot phase from `GET /api/v1/server`, and its own process boots no harness runtime

### Requirement: The server binds the loopback port of its build channel

The server MUST bind `127.0.0.1` only, on the port of its build channel: 28431 for a production build and 8436 for a dev build. A dev build MUST use the value of `INFLEXA_SERVER_PORT` when it is set. A value that is not a whole number from 1 to 65535 MUST stop each command with an error that names the variable. A production build MUST NOT read or check the variable. It MUST bind the port before it writes the discovery file. Thus a second server on the same port fails at the bind, and it never replaces the file of the server that holds the port. A server MUST NOT write the discovery file when that file names a live server of this host, with a different pid, on a port other than its own port. It MUST stop with an error that names the discovery file, and the pid and the port of that server. A record on the own port of the server is stale, because the bind succeeded, and the server MUST replace it. A discovery file that exists but cannot be read MUST stop the server with an error that names the file. A failed bind MUST name the pid of the running server when the discovery file names a live server on that port. Otherwise the message MUST say that a different process holds the port.

#### Scenario: A second server stops at the bind

- **GIVEN** a server that holds port 8436
- **WHEN** a second server of the dev build starts
- **THEN** it exits with a message that names the pid of the first server, and the discovery file stays as it was

#### Scenario: A dev server binds the port of the variable

- **GIVEN** a server that holds port 8436
- **WHEN** a dev build with its own data home starts a server with `INFLEXA_SERVER_PORT=9536`
- **THEN** the second server binds port 9536, and both servers run at the same time

#### Scenario: A stale record on the own port is replaced

- **GIVEN** a discovery file that names the port of the server and a live pid of a different process, with no start token
- **WHEN** the server binds that port
- **THEN** it writes its own discovery file

#### Scenario: A second server on another port of the same data root stops

- **GIVEN** a live server that holds port 8436, and whose discovery file is in the data root
- **WHEN** a dev build on the same data root starts a server with `INFLEXA_SERVER_PORT=9536`
- **THEN** it exits with a message that names the discovery file, and the pid and the port of the first server, and the discovery file stays as it was

#### Scenario: An unreadable discovery file stops the server

- **WHEN** the discovery file exists, but the server cannot read it
- **THEN** the server exits with an error that names the file, and nothing replaces the file

#### Scenario: A production build ignores the variable

- **WHEN** a production build starts a server with `INFLEXA_SERVER_PORT=9536`
- **THEN** it binds port 28431

#### Scenario: A server of the former version keeps its port until it stops

- **GIVEN** a production server of an older version that holds port 8431 and has active work
- **WHEN** a client of the new version connects
- **THEN** the client reaches that server on port 8431 through the discovery file, and a server that starts after it stops binds port 28431

#### Scenario: A bad port stops the command

- **WHEN** a dev build runs with `INFLEXA_SERVER_PORT=abc`
- **THEN** the command stops with an error that names `INFLEXA_SERVER_PORT`

### Requirement: The discovery file names the running server

After the bind, the server MUST write the discovery file `<default data root>/server.json`, or `server.dev.json` for a dev build. The default data root is `inflexa` under the data home of the platform. `INFLEXA_DATA_DIR` and `dataDir` do not move the file, because the server is one for each data home: each client must find the one server, whatever its data root. The file MUST hold the pid, the port, the bearer token, the package version, the API version, the start time, the build channel, the machine id, the host name, the start token of the process, and the install of its binary: the path of the executable and the install channel (`installer`, `homebrew`, `npm`, or `source`). The server MUST write it with mode 0600, through a temporary file and a rename, so that a reader never sees a part of the file. At its exit, the server MUST remove the file only when the file names its own pid.

A client MUST read the file again at each request. Thus a client that outlives a restart of the server sends the new token.

When `inflexa server status` or the error of a different API version prints the path of a binary, the client MUST write the path as a quoted string with an escape for each character outside printable ASCII. A different process of the same user can write the file, and a terminal acts on a control character.

`INFLEXA_SERVER_FILE` MUST replace the path of the file. A client under this variable MUST NOT start a server, because a different owner starts and stops that server, for example a test.

#### Scenario: The file holds the token with a narrow mode

- **WHEN** the server binds its port
- **THEN** the discovery file exists with mode 0600, and it holds the pid, the port, the token, the versions, the start time, the channel, the machine id, the host name, the start token of the process, and the path and the install channel of the binary

#### Scenario: A stop removes only its own file

- **GIVEN** a discovery file that names a different pid
- **WHEN** the server exits
- **THEN** the file stays

#### Scenario: A test names its own server

- **GIVEN** `INFLEXA_SERVER_FILE` names the discovery file of a test server
- **WHEN** an `instance` command runs and the server does not answer
- **THEN** the command fails with the instruction to start the server, and it starts no server

#### Scenario: A file of an older server

- **GIVEN** a discovery file with no install of the binary
- **WHEN** a client reads the file
- **THEN** the client reads the server with an unknown path and channel

#### Scenario: A path with a control character

- **GIVEN** a discovery file whose install path holds an escape character and a newline
- **WHEN** a client prints the path and the install channel of the server binary
- **THEN** the output holds the path as a quoted string with `\u001b` and `\n`, and no raw control character

### Requirement: Each API request carries the bearer token or a session cookie

At its start, the server MUST make a random 256-bit token, and it MUST write the token only to the discovery file. Each request to a path under `/api/` MUST send `Authorization: Bearer <token>`, or the valid session cookie of a browser sign-in (refer to "A browser signs in with a one-time link"). The sign-in request `GET /api/v1/session` needs no credential, because its nonce proves it. `GET /api/v1/server/proof` needs none, because a client asks it before it sends a credential. `POST /api/v1/session/nonce` accepts only the bearer token. A request with no valid credential MUST get 401 `unauthorized`. The server MUST compare the token in constant time. The token proves that the caller is a process of the OS user that can read the file. One server serves one OS user, thus each client acts as that user: the ask grants MUST use the one user id `local`, and each client can answer each pending ask.

#### Scenario: A request with no token

- **WHEN** a request to `GET /api/v1/projects` sends no `Authorization` header and no session cookie
- **THEN** the server answers 401 with the error `unauthorized`

#### Scenario: A request with a session cookie

- **GIVEN** a browser that signed in through `inflexa gui`
- **WHEN** the browser sends `GET /api/v1/projects` with its session cookie and no `Authorization` header
- **THEN** the server answers 200 with the projects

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

### Requirement: The server state gives the stop and the boot progress

`GET /api/v1/server` and the 202 body of `POST /api/v1/server/boot` MUST give `stopping` in each phase. Its value MUST be the mode of a stop in progress (`now` or `drain`), or `null` while the server runs. A stop that a signal starts MUST give `now`. After the start of a stop, it MUST keep the mode until the process exits. The phase does not change because of a stop.

In the phase `starting`, the body MUST give `boot` with these fields:

- `attemptStartedAt`: the start of the boot attempt.
- `step`: the step that runs now, with its `id` and its `startedAt`. It is `null` before the first step starts.
- `done`: each step of the attempt that ended, in the boot order, with its `id`, its `startedAt`, and its `endedAt`.

The step ids MUST be these, in the boot order: `container_engine`, `proxy`, `images`, `containers`, `credential`, `embedder`, and `runtime`. The steps `proxy` and `credential` MUST run only in `cliproxy` mode. A step ends when the next step starts. A new attempt after `failed` MUST start with an empty `done` list.

From the start of the pull of the step `images`, its `step` MUST give `progress` with `doneBytes` and `totalBytes`. `doneBytes` is the sum of the moved bytes of the pulled images, and it is 0 at the start. `totalBytes` is the sum of their sizes, or `null` until each size is known. A size that the registry manifest does not give keeps `totalBytes` at `null`. A pull through `compose pull` moves no byte figure: `doneBytes` stays 0, or keeps the last figure of an engine pull that fell back to `compose pull`.

In the phase `failed`, the body MUST give `attemptStartedAt`, `failedAt`, and `failedStep`. `failedStep` is the id of the step that ran at the fault. It is `null` for a fault before the first step, for example a model connection that is not valid.

The 503 `unavailable` body of a route that needs the runtime MUST give `details.step` beside `details.phase`. In the phase `starting`, the value is the id of the step that runs now. In the phase `failed`, it is `failedStep`. Before the first step, it is `null`.

Each time MUST be an ISO 8601 string.

#### Scenario: The first boot shows the image pull

- **GIVEN** a server in `cliproxy` mode whose boot pulls the missing images
- **WHEN** a client sends `GET /api/v1/server`
- **THEN** the body has the phase `starting`, `boot.step.id` set to `images`, and the start time of that step
- **AND** `boot.done` gives `container_engine` and `proxy`, each with its start time and its end time

#### Scenario: The pull reports its bytes

- **GIVEN** a boot whose engine socket resolves, and a pull that moved 40 MB of 120 MB
- **WHEN** a client sends `GET /api/v1/server`
- **THEN** `boot.step.progress` gives `doneBytes` 40 MB and `totalBytes` 120 MB

#### Scenario: The pull reports at its start

- **GIVEN** a boot that pulls a missing image, and registry manifests that do not answer yet
- **WHEN** a client sends `GET /api/v1/server` before the first byte moves
- **THEN** `boot.step.progress` gives `doneBytes` 0 and `totalBytes` `null`
- **AND** `totalBytes` gives the sum of the sizes after each manifest answers

#### Scenario: A drain stop shows in the server state

- **GIVEN** a server in the phase `ready`
- **WHEN** a client sends `POST /api/v1/server/shutdown` with the mode `drain`
- **THEN** each `GET /api/v1/server` until the exit gives `stopping` set to `drain`, and the phase stays `ready`

#### Scenario: A signal stop shows in the server state

- **GIVEN** a server in the phase `ready`
- **WHEN** the server gets SIGTERM
- **THEN** each `GET /api/v1/server` until the exit gives `stopping` set to `now`, and a new chat turn gets 503 `draining`

#### Scenario: A failed boot gives its times and its step

- **GIVEN** a boot that fails while it starts the containers
- **WHEN** a client sends `GET /api/v1/server`
- **THEN** the body has the phase `failed`, `failedStep` set to `containers`, the start time of the attempt, and the time of the failure

#### Scenario: A fault before the first step has no step

- **GIVEN** a model connection that is not valid
- **WHEN** the server boots
- **THEN** the phase is `failed` and `failedStep` is `null`

#### Scenario: A runtime route names the step

- **GIVEN** a server whose boot runs the step `images`
- **WHEN** a client sends `GET /api/v1/analyses/a1/runs`
- **THEN** the server answers 503 `unavailable` with `details.phase` set to `starting` and `details.step` set to `images`

#### Scenario: A new attempt starts with no done step

- **GIVEN** a server in the phase `failed`
- **WHEN** a client sends `POST /api/v1/server/boot`
- **THEN** the body has the phase `starting`, a new `boot.attemptStartedAt`, and no step of the failed attempt in `boot.done`

### Requirement: The boot pulls the missing images through the engine API

The boot gate of the server and of `inflexa up` MUST pull only the images that the engine does not hold. When the engine socket resolves, the gate MUST pull each missing image through the engine API. It MUST report the moved bytes, and the total bytes from the registry manifests. An image reference that pins a digest MUST pull that digest. The step `images` MUST end only when the engine holds each image under the reference of the compose file.

When no engine socket resolves, the gate MUST pull with `compose pull` and report no bytes. For Docker, the socket is the `unix://` path of `DOCKER_HOST`. With no `DOCKER_HOST`, it is the `unix://` endpoint of the current Docker context. The path counts only when it exists on disk. A `DOCKER_HOST` or a context endpoint that is not a unix socket resolves no socket. The gate MUST also use `compose pull` in these conditions:

- The engine API cannot start a pull: the socket does not answer, or the response is not OK.
- An engine pull completes, but the engine does not hold the image under its reference.

An error event in the pull stream of the engine MUST fail the gate with the reason of the engine. A stream that breaks before its end MUST also fail the gate.

The pull MUST write one line at its start and one line for its outcome.

#### Scenario: Podman reports the bytes of the pull

- **GIVEN** a Podman machine that runs, and a Postgres image that the engine does not hold
- **WHEN** the server boots
- **THEN** the gate pulls the image through the engine API, and the step `images` gives the moved bytes and the total bytes

#### Scenario: Docker reports the bytes of the pull

- **GIVEN** Docker as the container runtime, a current context with a unix socket that exists, and a Postgres image that the engine does not hold
- **WHEN** the server boots
- **THEN** the gate pulls the image through the engine API, and the step `images` gives the moved bytes and the total bytes

#### Scenario: A remote Docker daemon pulls with compose

- **GIVEN** Docker as the container runtime, a `DOCKER_HOST` that starts with `tcp://`, and a Postgres image that the engine does not hold
- **WHEN** the server boots
- **THEN** the gate pulls with `compose pull`, and the step `images` gives no `progress`

#### Scenario: The engine refuses a pull

- **GIVEN** an engine socket that resolves, and a pull stream that ends with an error event
- **WHEN** the server boots
- **THEN** the phase is `failed` with the reason `infra_unready`, `failedStep` is `images`, and the message gives the reason of the engine

### Requirement: A client starts a server when none answers

An `instance` command MUST connect to the server before its action runs. The client MUST read the discovery file and probe `GET /api/v1/server` with a limit of 2 s. A server that answers in any phase counts. A file whose process is dead is stale, and the client MUST remove it, after it reads the file again. The client MUST use the liveness rule of the instance lock: on this machine, a dead pid or a pid with a different start time is a dead process, and the port of such a file MUST get no request. A listener that proves itself is a server of this machine, whatever machine id the file names. With no proof, a file of a different machine id names the server of that host, which shares the data folder. The client MUST NOT remove that file or start a server. The command MUST fail with a message that names the host and the file, and that says to stop Inflexa on that host, or to remove the file if that host is gone.

A file with a start token whose process lives but whose port does not answer names a busy server. A file with no start token does not prove that the pid is the server, thus the client MUST go to the start, as for no server. The client MUST then probe again until the server answers, up to 30 s, and it MUST tell the person that it waits. It MUST NOT start a second server, because a second server cannot bind the port. If the process ends during the wait, the file is stale. If the server does not answer within 30 s, the command MUST fail with a message that names the pid, the port, and the server log.

When no server answers, the client MUST take the `server-spawn` lock, read the file again, and run `inflexa server start`. Then it MUST probe until the server answers, up to 30 s. A client that finds the lock held MUST start nothing, and it MUST wait for the server that the holder starts. Thus two clients that find no server start one server. The client MUST tell the person that it starts the server, and it MUST name the server log.

The client MUST compare the package version of the server with its own version. An update replaces the binary, but the old server keeps its old code. When the server is older and has no active work, the client MUST stop the server and start a server of its own version. When the server is older and has active work, the client MUST keep the server, and it MUST tell the person to run `inflexa server stop` when the work ends. When paused runs are all the active work, the client MUST name them in the place of this line, and MUST give the two ways out: a resume of the run, or `inflexa server stop` and a retry of the run in the new version. A run with a step that works, and a wait that ends on its own, are not paused. The client MUST NOT stop a newer server. A client that starts no server (`INFLEXA_SERVER_FILE`) MUST NOT stop a server.

A server whose `apiVersion` differs from the API version of the client, and that the client does not replace, MUST be refused, with the instruction to run `inflexa server stop`. The message MUST name the path and the install channel of the server binary and of the client binary, or say that the server did not record them.

#### Scenario: The first command starts the server

- **GIVEN** no server runs
- **WHEN** the person runs `inflexa ls`
- **THEN** the command starts the server in the background, waits until it answers, and lists the analyses

#### Scenario: Two clients start one server

- **GIVEN** no server runs
- **WHEN** two `instance` commands start at the same time
- **THEN** one of them starts the server, and both use that server

#### Scenario: A busy server

- **GIVEN** a server process that lives, and that does not answer the probe within 2 s
- **WHEN** the person runs an `instance` command
- **THEN** the command waits up to 30 s for the answer, and it starts no second server

#### Scenario: An idle server of an older version

- **GIVEN** a server of an older version with no active work, after an update
- **WHEN** the person runs an `instance` command
- **THEN** the command stops that server and starts a server of its own version

#### Scenario: A busy server of an older version

- **GIVEN** a server of an older version with a chat turn that runs
- **WHEN** the person runs an `instance` command
- **THEN** the command uses that server and tells the person to run `inflexa server stop` when the work ends

#### Scenario: An older server that only a paused run holds

- **GIVEN** a server of an older version whose only work is a run that waits for a resume
- **WHEN** the person runs an `instance` command
- **THEN** the command keeps that server, names the run, and gives the resume and `inflexa server stop` as the two ways

#### Scenario: A server of a different API version

- **WHEN** the server answers with an `apiVersion` that the client does not speak
- **THEN** the command fails, names the two versions, the path and the install channel of each binary, and tells the person to run `inflexa server stop`

### Requirement: The server process runs with a large file pool

The server process MUST request a file pool of at least 64 threads, and at least 4 threads for each core, when the CLI sets the pool. The pool size comes from the variable `UV_THREADPOOL_SIZE` of the process, and the runtime clamps it to 2 to 1024. When the environment of the person already sets the variable, the server MUST keep that value and request nothing. Thus a hung mount that holds the 16 threads of one staging walk, or the reads of one folder list, leaves threads for each other file call of the server.

`inflexa server start` MUST give the value to its detached child in the environment of the child, on each platform.

The walk child of a search MUST NOT get the large pool. Its environment MUST hold no `UV_THREADPOOL_SIZE`, also when the person set one, thus it runs with the default pool. A large pool makes a walk about two times slower.

#### Scenario: A hung mount leaves threads for the other calls

- **GIVEN** a server-like process that started with the pool of the server, and at least 16 file opens that never return, 2 times the core count when that is more
- **WHEN** the process reads a folder
- **THEN** the read answers

#### Scenario: The detached child gets the pool

- **WHEN** `inflexa server start` starts its child
- **THEN** the environment of the child holds `UV_THREADPOOL_SIZE` with the value of the server

#### Scenario: A value of the person stays

- **GIVEN** an environment that sets `UV_THREADPOOL_SIZE=8`
- **WHEN** the server starts
- **THEN** the pool size of the server stays 8

#### Scenario: The walk child keeps the default pool

- **GIVEN** a server whose environment holds `UV_THREADPOOL_SIZE`
- **WHEN** the server starts a walk child
- **THEN** the environment of the child holds no `UV_THREADPOOL_SIZE`

### Requirement: The server runs until a stop

The server MUST run until one of these stops it: `POST /api/v1/server/shutdown`, Ctrl+C, SIGTERM, or SIGHUP. It MUST NOT exit because no client is connected. Each stop MUST run the shutdown hooks, the runtime shutdown and the provenance flush, and then remove the discovery file and release the instance locks. A second Ctrl+C during the shutdown MUST exit at once.

A stop signal (Ctrl+C, SIGTERM, or SIGHUP) MUST start a `now` stop, and the process MUST exit with 128 + the signal number. A signal during a stop that a client asked for MUST exit at once with that code. The stop then keeps the mode of the client.

At the start of each stop, the server MUST write one line to its output: its pid, the time, and the reason. The reason is the mode that a client asked for, or a stop signal.

`POST /api/v1/server/shutdown` with `{mode}` MUST answer 202 with the mode and the count of the running chat turns, and then stop. A stop MUST refuse each new chat turn at once with 503 `draining`. The mode `drain` MUST wait up to 60 s for the running chat turns. Then each mode MUST abort the turns that still run, wait up to 5 s for them to unwind, and exit. A second stop request MUST start nothing and give the mode of the first. A run is a durable workflow, thus it MUST continue at the next start of a server.

`GET /api/v1/server/activity` MUST give the work that a stop interrupts:

- the mode of a stop in progress
- the count of the running chat turns
- the count of the runs whose workflow is live, from the count of the live durable work

A ledger read that fails MUST give the state `unreadable`. A server with no runtime MUST give `no_runtime`.

#### Scenario: An idle server stays up

- **GIVEN** a server with no client for one hour
- **WHEN** a client sends a request
- **THEN** the same server process answers

#### Scenario: A drain stop waits for a turn

- **GIVEN** a chat turn that runs
- **WHEN** a client sends `POST /api/v1/server/shutdown` with the mode `drain`
- **THEN** a new chat turn gets 503 `draining`, and the server exits after the running turn ends or after 60 s

#### Scenario: The log tells why the server stopped

- **WHEN** a detached server gets SIGTERM
- **THEN** the server log gets one line with the pid, the time, and the stop signal as the reason

### Requirement: The server commands start, inspect, and stop the server

The `server` commands MUST be `machine` or `standalone` commands.

- `inflexa server start` MUST start the server in the background, as the requirement "inflexa server start runs the server in the background" says.
- `inflexa server status` MUST show if a server runs. For a running server, it MUST show the pid, the port, the phase, the start time, the versions, the active work, and the log path. For the server and for the client, it MUST show the path and the install channel of the binary, when the discovery file holds them. `--json` MUST give the same data as one JSON document. It MUST write nothing: a stale discovery file stays for `server stop`.
- `inflexa server stop` MUST send the stop request with the mode `now`, or `drain` with `--drain`. Then it MUST wait for the exit of the pid, up to 60 s for `now` and 120 s for `drain`. With no server, it MUST say so and succeed. A stale discovery file MUST be removed. A live pid that does not answer MUST fail with the pid to end. A server that does not prove itself MUST get a stop signal, and no request, when the start time of its process equals the one of the file. If not, the command MUST fail with the pid.
- `inflexa server logs` MUST print the path of the server log and its last lines, 50 by default or `--lines <n>`. `--follow` MUST then print each line that the server appends, also across a rotation, until Ctrl+C. Its cost MUST follow the count of lines, not the size of the file.
- `inflexa server walk <scope> [--hidden] [--depth <n>] [--width <n>]` MUST walk the scope and write the binary records of the walk to stdout. It MUST be hidden from the help. It is the child of a search, and it is not a command for a person.

#### Scenario: A stop with no server

- **GIVEN** no discovery file
- **WHEN** the person runs `inflexa server stop`
- **THEN** the command prints that no server runs and exits 0

#### Scenario: The status of a running server

- **WHEN** the person runs `inflexa server status --json` and a server answers
- **THEN** the document has the state `running`, the pid, the port, the phase, the versions, the activity, and the log path
- **AND** the server and the client each have the path and the install channel of the binary

#### Scenario: The walk command is hidden

- **WHEN** the person runs `inflexa server --help`
- **THEN** the help lists `start`, `status`, `stop`, and `logs`, and not `walk`

### Requirement: An upgrade stops the old server

After `inflexa upgrade` replaces the binary, it MUST stop the server of the old version, so that the next command starts the new one. With no active work, it MUST stop the server with the mode `drain`. With active work, or when the activity read fails, it MUST ask the person first in a terminal. The default answer MUST be No. With no terminal, or with the answer No, the old server MUST keep running, and the command MUST say that `inflexa server stop` stops it.

#### Scenario: An upgrade with a busy server and no terminal

- **GIVEN** a server with a run whose workflow is live
- **WHEN** `inflexa upgrade` completes with no terminal
- **THEN** the old server keeps running, and the command names the work and `inflexa server stop`

### Requirement: A client reaches the server state only through the API

The TUI and the API client MUST read and change the server state only through the HTTP API. A lint rule MUST refuse a static import from the TUI or the API client of these parts: the SQLite layer, the server, the bus, the harness runtime, and a module that holds state or does I/O. The rule MUST permit these parts: the pure harness contracts, the pure data profile view, the pure plan and part readers, the file check of an exported provenance document, and the update module. A type-only import of a server row type MUST also be refused, because each wire type comes from the shared API types.

The rule reads the module path of a re-export and of a dynamic `import()` the same way. A dynamic `import()` in the TUI or the API client MUST name its module with a written-out path: a string literal, or a template literal with no interpolation. The lint MUST refuse each other source, for example an interpolation, a variable, or a concatenation, because the rule cannot read a path that the program computes.

#### Scenario: The TUI imports the database

- **WHEN** a file of the TUI imports the SQLite query layer
- **THEN** the lint fails with the instruction to call a route of the server

#### Scenario: A client computes the path of a dynamic import

- **WHEN** a file of the TUI or of the API client calls `import()` with a template literal that holds an interpolation, or with a variable
- **THEN** the lint fails with the instruction to write the path out

#### Scenario: A client imports a pure helper lazily with a written-out path

- **WHEN** a file of the API client calls `import()` with a string literal or a template literal with no interpolation that names a permitted part
- **THEN** the lint reports nothing for that import

### Requirement: The API has one error body and one list shape

Each error response MUST have the body `{error, message, details?}`, and each code MUST have one status:

| Code | Status |
|-|-|
| `invalid_json`, `validation_error` | 400 |
| `unauthorized` | 401 |
| `forbidden` | 403 |
| `not_found` | 404 |
| `conflict`, `busy`, `locked`, `agent_thread` | 409 |
| `body_too_large` | 413 |
| `range_not_satisfiable` | 416 |
| `internal_error` | 500 |
| `unavailable`, `draining` | 503 |

A `validation_error` MUST carry the zod flatten output in `details`. A 500 MUST carry a generic message, and the cause MUST go only to the log. An unknown path MUST get 404 `not_found`.

Each list MUST take the query values `page` (zero-based, default 0) and `perPage` (default 100, cap 200). A bad value MUST fall back to the default, and it MUST NOT give a 400. A `page` whose offset, the page times `perPage`, is not a safe integer is a bad value. The response MUST be `{<resource>: T[], total, page, perPage, hasMore}`, where the key names the resource. A list MUST add a different field to this shape only when its own requirement names that field, for example `folder` of the folder list.

The transcript read `GET {T}/messages` is the one list that pages by a cursor. It takes `before` and `limit` in place of `page` and `perPage`, as its own requirement states.

These lists have no page. The recent-file read `GET /api/v1/fs/recents` takes `limit` in place of `page` and `perPage`, and it gives `{entries}` only. The pins of a project, `GET /api/v1/projects/:projectId/evidence-pins`, take no `page`, `perPage`, or `limit`, and they give `{pins}` only. The regions of a file, `GET /api/v1/projects/:projectId/files/regions`, take `path` and no `page`, `perPage`, or `limit`, and they give `{regions}` only. The requirement of each one states it.

#### Scenario: A body that is not JSON

- **WHEN** a client sends `POST /api/v1/projects` with a body that is not JSON
- **THEN** the server answers 400 with the error `invalid_json`

#### Scenario: A bad page value

- **WHEN** a client sends `GET /api/v1/projects?perPage=abc`
- **THEN** the server answers with `perPage` 100

#### Scenario: A page past the safe integers falls back

- **WHEN** a client sends `GET /api/v1/projects?page=99999999999999999999`
- **THEN** the server answers 200 with `page` 0

#### Scenario: The recent-file read has no page

- **WHEN** a client sends `GET /api/v1/fs/recents?page=2`
- **THEN** the server answers 200 with `{entries}` and no paging fields, and `page` changes nothing

### Requirement: A JSON body has a byte limit

A route that reads a JSON body MUST refuse a body above its byte limit with 413 `body_too_large` before it parses the body, and the route MUST make no change. The server MUST stop the read at the limit, also for a body with no `Content-Length`. The limit of each route is 1 MiB. A route that must take more states its own limit:

- A customization route that writes the content of a file takes six times the largest file of the store, and 1 MiB more.
- A route that takes a list of item paths takes 16 MiB, because the items of a source have no count limit.

#### Scenario: A body above the limit

- **WHEN** a client sends `POST /api/v1/projects` with a body of 1 MiB and one byte
- **THEN** the server answers 413 with the error `body_too_large`, and no project exists

#### Scenario: A body at the limit

- **WHEN** a client sends a JSON body of exactly 1 MiB to a route with the default limit
- **THEN** the route reads the body

#### Scenario: A body with no length

- **WHEN** a client sends a body above the limit in chunks, with no `Content-Length`
- **THEN** the server answers 413 with the error `body_too_large`, and it reads no more than the limit and one chunk

#### Scenario: A file at the limit of the store

- **WHEN** a client sends the content of an agent file, an agent prompt, a skill file, or a template file at the limit of the store, in which each character is a control character
- **THEN** the route saves the file

#### Scenario: A large input set

- **WHEN** a client sends `POST /api/v1/analyses` with a list of paths whose body is larger than 1 MiB
- **THEN** the route reads the body

### Requirement: An analysis route checks the analysis and its instance lock

Each route under `/api/v1/analyses/:analysisId` MUST answer 404 `not_found` when no analysis has the id. At the first request for an analysis, the server MUST take the instance lock of that analysis. It MUST hold the lock until it exits. A lock that a different live process holds MUST give 409 `locked` with `details.holderPid`. The lock keeps one provenance recorder on each signed chain across processes, as a fence against an installed binary from before the server.

#### Scenario: An analysis that a different process holds

- **GIVEN** a different live process that holds the instance lock of analysis `a1`
- **WHEN** a client sends `GET /api/v1/analyses/a1`
- **THEN** the server answers 409 `locked` with the pid of the holder

### Requirement: The thread stream and the run stream use SSE

The server MUST use SSE only for the stream of a thread and for the run stream. Each frame MUST be `data: <JSON>` and a blank line, with no `event:` field. The stream MUST send the comment `: open` at once, so that the headers go out before the first frame. It MUST send the comment `: ping` each 5 s, because `Bun.serve` closes a connection that is silent for 10 s.

Each event of the thread stream MUST carry an `id:` line with the cursor of the event, and the same cursor in the body. A request with `Last-Event-ID` MUST continue after that cursor. A run client gets a full replay.

The run stream MUST deliver the parts of the harness run-event reader, and it MUST close when that reader settles. The reader ends a run that has a run row with a terminal part, also a canceled, a suspended, a failed, and a wedged run. The harness `run-event-stream` capability lists the cases with no terminal part. A run of a different analysis MUST get 404 `not_found`.

#### Scenario: A quiet run keeps its stream

- **GIVEN** a run stream with no part for 30 s
- **WHEN** the client reads the stream
- **THEN** it gets a `: ping` comment each 5 s, and the connection stays open

#### Scenario: A canceled run closes its stream

- **WHEN** a client cancels a run that a second client streams
- **THEN** the second client gets a `data-run-failed` part with the reason `canceled`, and the stream closes

### Requirement: The chat API carries the view contract of the harness

The local chat API MUST use the view contract of the harness for message references and card parts. The API version stays the same.

#### Scenario: A message describes compared views

- **GIVEN** a client sends a view reference with a second side and matched columns
- **WHEN** the server accepts the message at `POST {T}/chat`
- **THEN** the turn gets the comparison, the Kaplan–Meier roles `event`, `eventIs`, and `subject`, and the `chosen` roles, including an explicit null column

#### Scenario: A card opens a second file view

- **GIVEN** the harness emits a card with a `beside` view
- **WHEN** a client reads `GET {T}/stream`
- **THEN** the card frame carries the second view and its link setting

### Requirement: A message gets a 202 answer and no stream

`POST {T}/chat` with `{messageId, message}` MUST give the message to the chat turns of the harness. The client makes the message id. The answer MUST be 202 with `{messageId, turnId, disposition}`, and it MUST carry no frame. The disposition is `started` when the message opened a turn. It is `queued` when the message went into the inbox of the turn that runs.

The harness makes the id of a turn. The server MUST register a turn that the message opened, and a stop of the server MUST also wait for a turn that still opens. A second send with the same message id MUST give the answer of the first send.

The body MAY hold `references`, the objects that the person attached to the message, in the form of the `TurnReferencesSchema` of the harness. The server MUST give them to the turn. When one attached reference is not correct, the server MUST refuse the message. It MUST ignore a reference of a kind that the harness does not know, because an app can be newer than its server. A `view` MUST NOT refuse the message.

A client MUST NOT create a thread through `POST {T}/chat`. The thread MUST already exist and belong to `analysisId`, and when `threadType` is `conversation` it MUST match the canonical conversation thread resolved by `GET {A}/conversation`.

A refusal MUST be a JSON error:

- 404 for an absent thread, a non-canonical conversation thread, a thread of a different analysis, or an archived thread
- 400 `validation_error` for a reference that the schema or the harness refuses, with the reason
- 409 `conflict` for a message id that names a different message, or that comes again with different references
- 500 for a turn that cannot prepare or has no agent

At the end of each turn that a message opened, the server MUST record the summary of the turn. It MUST also start the flush of the package adds that the turn queued. A client that disconnects MUST NOT stop a turn.

#### Scenario: An absent thread id is refused

- **GIVEN** a thread id that no thread of the analysis has
- **WHEN** a client sends `POST {T}/chat` with that id
- **THEN** the server gives 404 `not_found`, and no thread is created

#### Scenario: A message on an archived thread is refused

- **GIVEN** an archived thread of the analysis
- **WHEN** a client sends `POST {T}/chat` to it
- **THEN** the server gives 404, it starts no turn, and the thread stays archived

#### Scenario: A message during a turn

- **GIVEN** a turn that runs on a thread
- **WHEN** a client sends a message to the same thread
- **THEN** the answer is 202 `queued` with the id of the turn that runs, and the server starts no turn

#### Scenario: A message with a quote of a report

- **GIVEN** a message with one `quote` reference that names a report, a block, and the selected text
- **WHEN** a client sends it to `POST {T}/chat`
- **THEN** the turn of the harness gets the reference with the message

#### Scenario: A reference that is not correct

- **GIVEN** a message with a reference that has no kind, or with a path that holds a credential
- **WHEN** a client sends it to `POST {T}/chat`
- **THEN** the server gives 400 `validation_error`, and no turn starts

#### Scenario: A reference of a newer app

- **GIVEN** a message with a reference of an unknown kind, and with a view that the server cannot read
- **WHEN** a client sends it to `POST {T}/chat`
- **THEN** the answer is 202, and the turn gets the other references

#### Scenario: A send again with the same message id

- **GIVEN** a message that gave `started`
- **WHEN** the client sends it again with the same message id
- **THEN** the answer is the same, and the thread holds one message

### Requirement: The stream of a thread carries its turns across their ends

`GET {T}/stream` MUST give the events of the harness thread stream, live, until the client leaves. The events are `turn-started`, `frame`, `turn-ended`, `item`, `background-item`, `call-part`, and `attention`. A `call-part` event gives one live part of a background call. An `attention` event gives why the thread waits for a person, or `null`. A wake turn, and a turn of each client, MUST come on the same stream. An absent thread, an archived thread, or a thread of a different analysis MUST get 404. A `Last-Event-ID` that is not a cursor of this stream MUST get 400 `validation_error`.

An `item` event MUST carry the source of the item and its display: a title, and a detail when the kind has one. A client draws an item from that display, because the event carries no payload.

`GET {T}/stream?from=start` MUST give the events of the thread from before its first event. A `Last-Event-ID` MUST take precedence over `from`. A `from` with a different value MUST get 400 `validation_error`. The stream route MUST accept the thread of an agent instance of the analysis. The stored display of an instance holds no message, thus its stream is the one source of its conversation.

The newest page of `GET {T}/messages` MUST carry the cursor of the stream of the thread in `cursor`, read before the page. An older page MUST carry `null`. A client opens the stream from that cursor, thus no turn falls between the page and the stream.

`POST {T}/turns/:turnId/interrupt` MUST stop the model request of the turn that holds the thread, and give `interrupted`, `no_request`, or `not_found`. A turn that a different process runs MUST give 202 `sent`. A turn that ended, or that does not hold the thread, MUST give the outcome `not_found`. A turn can end between the offer and the key.

`GET {T}/turns/:turnId?wait=end` MUST wait for the summary of a turn that runs, at most 5 s. The server records the summary a moment after the stream gives the end of the turn. `POST {T}/turns/:turnId/abort` MUST stop the turn for each client, and the background calls of the turn MUST run on. `GET {T}/turns` and `GET {T}/turns/:turnId` MUST give the running turns and the newest 100 ended turns. The answer of an ask MUST reach the turn that waits for it, through the chat turns of the harness.

#### Scenario: A client continues after a break

- **GIVEN** a client that got the events of a turn up to the cursor `c`
- **WHEN** it opens the stream again with `Last-Event-ID: c`
- **THEN** it gets the events after `c`, and no event again

#### Scenario: A wake turn reaches an open stream

- **GIVEN** a client that reads the stream of a thread with no turn
- **WHEN** the end of a background call starts a wake turn
- **THEN** the client gets `turn-started`, the frames of the turn, and `turn-ended`

#### Scenario: A client reads the conversation of a planner

- **GIVEN** a planner instance of a conversation, with one turn that ended
- **WHEN** a client sends `GET {T}/stream?from=start` for the thread of the planner
- **THEN** the client gets the `item` of the message to the planner, then the `turn-started`, the frames, and the `turn-ended` of its turn

### Requirement: The server lists the agent instances of a thread

`GET {T}/agents` MUST give the agent instances of the thread in the list shape, with the key `agents`. Each instance MUST carry its handle, its kind, the id of its thread, its state, and its generation. The state is `idle`, `working`, or `asking`. The generation is the count of the reports of the instance. A thread has at most one instance of each kind and key, thus one page MUST hold the whole list. An absent thread, an archived thread, or a thread of a different analysis MUST get 404 `not_found`.

#### Scenario: A planner that asks

- **GIVEN** a conversation whose planner waits for the answer to its question
- **WHEN** a client sends `GET {T}/agents`
- **THEN** the list holds `planner` with the state `asking` and the id of the planner thread

#### Scenario: An absent thread id is refused on agents

- **WHEN** a client sends `GET {T}/agents` for a thread id with no row
- **THEN** the server gives 404 `not_found`

### Requirement: The server gives the background calls and the inbox of a thread

`GET {T}/background` MUST give the descriptors of the background calls of the thread: the calls that run, then the calls that ended in the last 24 hours. The harness caps the list at 50 items. Thus the answer MUST be one page of the list shape, with the key `items` and the page 0. Its `perPage` MUST be the count of the items. `POST {A}/work/:workId/stop` MUST stop one active work of the analysis. For a background call, the stop MUST end the call and not its turn. `DELETE {T}/inbox/:messageId` MUST withdraw a message that waits in the inbox, and it MUST give `withdrawn`, `not_new`, or `not_found`.

#### Scenario: The stop of a background call

- **GIVEN** a background call of a turn that runs
- **WHEN** a client sends `POST {A}/work/:workId/stop` with the id of the call
- **THEN** the call ends as `canceled`, and the turn runs on

#### Scenario: The withdraw of a message that a turn took

- **GIVEN** a message that a turn took
- **WHEN** a client sends `DELETE {T}/inbox/:messageId` for it
- **THEN** the answer is `not_new`, and the turn keeps the message

### Requirement: Polls take the place of the bus

The server MUST NOT give a notification stream for each analysis. The bus MUST stay inside the server process. The stream of the open thread carries its turns. For each other change, a client MUST read an endpoint again at its own edges and on its own schedule.

The TUI MUST keep one poll interval while an analysis is open. The interval is 5 s while work is active, and 15 s otherwise. Each tick MUST do these reads:

- the runs of the analysis, and the Local files of its project with the state of the source and of each item, per `sidebar-live`
- a read of each run that the TUI observed non-terminal and that the runs read of the analysis does not hold, per `run-completion-notice`. The read is `GET {A}/run/:runId`. A run with an open read gets no second read, and at most 4 reads are open at one time.
- a probe of the server, `GET /api/v1/server`, per `tui-harness-chat`

When the server that the boot store saw ready answers the probe, the tick MUST also read these:

- the analysis, `GET {A}` with `touch=false`, per `workspace-context`
- the usage of the open session, per `sidebar-live`
- the row of the open thread, `GET {T}`, for its title
- the paused work of the analysis, `GET {A}/paused-work`, per `tui-harness-chat`

Thus an idle TUI sees the work of a different client at most 15 s late, and a turn on the open thread at once.

#### Scenario: A run that a different client started

- **GIVEN** a TUI that is idle on an analysis
- **WHEN** a run of the analysis starts from a different client
- **THEN** the TUI shows the run at its next tick, at most 15 s later

#### Scenario: A server that does not answer gets no more reads

- **GIVEN** a TUI whose server stopped
- **WHEN** the poll ticks
- **THEN** the TUI sends the probe, and it sends no read of the analysis, the usage, or the thread

### Requirement: /gui/ shows the activation page until Inflexa Pro is ready

Each server MUST redirect `/gui` to `/gui/`. While the server has no licensed bundle to serve, each `GET /gui/*` MUST give the activation page. The page holds no state and no credential, and it gets `Cache-Control: no-store`. Its `Content-Security-Policy` MUST permit only its own inline script and style, images of its own origin, and connections to its own origin. The page MUST link `/favicon.ico` as its icon. A request to `/gui/` MUST start an activation only when none ran after the server start. A request with no credential MUST NOT make the server ask Nexus again.

#### Scenario: A server with no credential

- **GIVEN** a server with no license key and no sign-in
- **WHEN** a browser requests `/gui/analyses/a1`
- **THEN** the server answers 200 with the activation page and `Cache-Control: no-store`

#### Scenario: A request with no credential does not ask again

- **GIVEN** a server in the state `unlicensed`
- **WHEN** a request with no credential asks for `/gui/`
- **THEN** the server answers the activation page, and it sends no request to Nexus

#### Scenario: The path with no trailing slash

- **WHEN** a browser requests `/gui`
- **THEN** the server answers 301 to `/gui/`

#### Scenario: The activation page shows the icon

- **WHEN** a browser requests `/gui/`
- **THEN** the page links `/favicon.ico` as its icon, and its CSP has `img-src 'self'`

### Requirement: The activation page signs in or takes a license key

The page MUST read its state from `GET /api/v1/license` each 2 s. The page MUST obey the frames 2a to 2d and 3a to 3c of the approved design of the first start. User text MUST say "Inflexa Pro". The text of the page MUST name no terminal command. When the state is `ready`, the page MUST load again.

- The page MUST offer the sign-in with the device flow and a field for a license key, as two choices with the word "OR" in the middle of the line between them.
- A click on "Sign in" MUST open the sign-in page in a new tab. During the sign-in, the page MUST show "Waiting for the sign-in", a link that opens the sign-in page again, and the field for a license key.
- When Nexus refused the license key, the page MUST show "This key is not valid. Check it, then try again." below the field, and the field MUST keep the key that the person typed.
- For an account with no seat, the page MUST name the email of the account when the state gives it, and MUST show "Sign in with another account". That button MUST send `POST /api/v1/license/switch-account`, and open the sign-in page in a new tab.
- While the server downloads the bundle, the page MUST show "License active" with the account of the license when the state gives it, a progress bar, the bytes that arrived, and the total bytes when the state gives them.
- When the download stopped, the page MUST show the bytes that arrived, the total bytes when the state gives them, the text "The connection ended before the download was complete. Inflexa starts the download again.", and a button "Try again" that starts an activation.
- For a license key with no seat, the page MUST say that the license key has no seat. Its button MUST say "Sign in", and it MUST send `POST /api/v1/license/switch-account`.

#### Scenario: The person signs in

- **GIVEN** a signed-in browser on the activation page
- **WHEN** the person selects the sign-in
- **THEN** the sign-in page opens in a new tab, and the page shows "Waiting for the sign-in" and a link that opens the sign-in page again

#### Scenario: Two choices

- **WHEN** the state is `signed_out`
- **THEN** the page shows the "Sign in" button, a line with the word "OR" in its middle, and the license key form

#### Scenario: A refused key

- **WHEN** the state is `signed_out` with `keyRefused`
- **THEN** the page shows the error below the key field, and the field holds the key that the person typed

#### Scenario: A download of the bundle

- **WHEN** the state is `checking` with `download`
- **THEN** the page shows "License active", a progress bar, and the bytes

#### Scenario: A stopped download

- **WHEN** the state is `failed` with `download`
- **THEN** the page shows the bytes, "Inflexa starts the download again.", and "Try again"

#### Scenario: A user with no seat

- **WHEN** the state is `unlicensed` with the email `dana@lab.org`
- **THEN** the page says that `dana@lab.org` has no license seat, tells the person to ask the admin of the team for a seat or to enter a key, and shows "Sign in with another account"

#### Scenario: A license key with no seat

- **WHEN** the state is `unlicensed` with `byKey`
- **THEN** the page says that the license key has no license seat, and its "Sign in" button sends `POST /api/v1/license/switch-account`

#### Scenario: A browser that is not signed in

- **WHEN** `GET /api/v1/license` answers 401
- **THEN** the page tells the person that this browser is not signed in to the Inflexa server, and it names no terminal command

### Requirement: The activation page has the look of Inflexa Pro and loads nothing

The activation page MUST use the colors, the radius, and the control look of Inflexa Pro. It MUST have a light theme and a dark theme, and it MUST follow the color scheme of the system. It MUST show the Inflexa wordmark as inline SVG, an image with the label "Inflexa", and the name "Inflexa Pro". In the wordmark, "inf" MUST take the primary color and "lexa" the text color. It MUST use the system fonts. The page MUST load no file: no font, no image, no style sheet, and no script outside the page.

#### Scenario: The dark theme

- **WHEN** the system of the browser uses the dark color scheme
- **THEN** the page uses the dark colors of Inflexa Pro

#### Scenario: The wordmark

- **WHEN** a browser shows the activation page in each state
- **THEN** the page shows the inline SVG wordmark "inflexa" above the name "Inflexa Pro", in the colors of the theme

#### Scenario: The page loads nothing outside itself

- **WHEN** a browser shows the activation page in each state
- **THEN** the browser sends no request other than the page and the calls under `/api/v1/license`
- **AND** the page has no element with a `src` attribute, no `<link>` element, and no `url(`, `@import`, or `@font-face` in its style

### Requirement: The license routes give the state of the GUI and take a credential

The routes under `/api/v1/license` MUST accept only the bearer token or a session cookie, the same as each other `/api/` route.

- `GET /api/v1/license` MUST answer 200 with the state: `signed_out` with a `notice` and an optional `keyRefused`, `signing_in` with `userCode`, `verificationUri`, and `expiresAt`, `checking` with an optional `license` and an optional `download`, `unlicensed` with an optional `email` and an optional `byKey`, `ready` with `version` and an optional `source`, or `failed` with a `message`, an optional `license`, and an optional `download`. `source` is the source of the last licensed answer. It is absent when that answer had no source, and when an activation gets no answer from Nexus and serves the recorded bundle. A daily question with no answer keeps the current `source`.
- `POST /api/v1/license/sign-in` MUST start the device flow, unless one runs, and answer 202 with the state.
- `POST /api/v1/license/check` MUST start an activation when the state is `idle`, `signed_out`, `unlicensed`, or `failed`, and answer 202 with the state. The page sends it at each load. Thus a person who got a seat, or who signed in with `inflexa auth login`, loads the page again.
- `POST /api/v1/license/sign-out` MUST sign the user out and answer 200 with the state `signed_out` and no notice. It MUST delete the license key, revoke the refresh token at Auth0 when it can, and delete the stored sign-in. It MUST end each browser session and each sign-in nonce of `inflexa gui`. A device flow that started before the sign-out, or whose start ran during it, MUST end with no effect: it shows no code, and it stores no sign-in. A sign-in that a client starts during a sign-out MUST start after it, and after a sign-out that succeeded it MUST start a new device flow. A failed delete MUST answer 500 `internal_error`, and it MUST change no license state and no browser session, except a device flow that the person confirmed during the delete: it stored nothing, thus it ends at `signed_out` with a notice. The sign-out deletes the license key and the stored sign-in each apart from the other: a file that it deleted before the failure stays deleted, and a new sign-out deletes the rest. A revocation of the refresh token that succeeded before the failure stays. An activation that runs at the sign-out MUST settle at `signed_out`.
- `POST /api/v1/license/switch-account` MUST work only in the state `unlicensed`. It MUST delete the license key and the stored sign-in, the same as a sign-out, then start the device flow, and answer 202 with the state. It MUST keep each browser session, because no GUI is served in `unlicensed`, and none is served again before a new credential gets a licensed answer. When an activation served the GUI during the delete, it MUST end each browser session, the same as a sign-out. In each other state, it MUST answer 409 `conflict` and change nothing. A failed delete MUST answer 500 `internal_error`.
- `POST /api/v1/license/key` MUST take `{key}`, keep the key, start an activation, and answer 202 with the state. The route trims the key. A key that is empty, longer than 256 characters, or not printable ASCII with no space gets 400 `validation_error`.

#### Scenario: A load of the page asks again

- **GIVEN** a server in the state `unlicensed`, and a person who got a seat
- **WHEN** the signed-in browser sends `POST /api/v1/license/check`
- **THEN** the server answers 202, and it asks Nexus for the license again

#### Scenario: A sign-in in progress

- **WHEN** a browser sends `POST /api/v1/license/sign-in` two times
- **THEN** the server starts one device flow, and the two answers give the same code

#### Scenario: A device flow that expires

- **GIVEN** a device flow that the person does not confirm
- **WHEN** the code expires
- **THEN** the state is `signed_out`, with a notice that names the expired code

#### Scenario: A key with a control character

- **WHEN** a browser sends `POST /api/v1/license/key` with a key that holds a newline in its middle
- **THEN** the server answers 400 `validation_error`, and it writes no key file

#### Scenario: An empty key

- **WHEN** a browser sends `POST /api/v1/license/key` with `{"key": ""}`
- **THEN** the server answers 400 `validation_error`, and it writes no key file

#### Scenario: No credential

- **WHEN** a request to `GET /api/v1/license` sends no bearer token and no session cookie
- **THEN** the server answers 401 `unauthorized`

#### Scenario: Ready with the source of a key

- **GIVEN** a stored license key, and Nexus that answers with the nickname `Lab PC 1` and the organization `Acme`
- **WHEN** the activation ends
- **THEN** `GET /api/v1/license` answers `{"state": "ready", "version": "v1.2.3", "source": {"kind": "key", "nickname": "Lab PC 1", "organization": {"id": "<uuid>", "name": "Acme"}}}`

#### Scenario: Ready with no answer from Nexus

- **GIVEN** a recorded bundle and a licensed answer 3 days ago
- **WHEN** the activation gets no answer from Nexus
- **THEN** `GET /api/v1/license` answers `ready` with no `source`

#### Scenario: A sign-out

- **GIVEN** a server in the state `ready` with a browser session, a stored sign-in, and a license key
- **WHEN** a client sends `POST /api/v1/license/sign-out`
- **THEN** the server answers 200 with `{"state": "signed_out", "notice": null}`, the key file and the sign-in file are gone, and the next request with the session cookie gets 401 `unauthorized`

#### Scenario: Another account

- **GIVEN** a signed-in user with no license seat, and a browser session
- **WHEN** the browser sends `POST /api/v1/license/switch-account`
- **THEN** the server answers 202 with the state `signing_in`, the sign-in file is gone, the browser session stays, and `/gui/` gives the activation page

#### Scenario: Another account while the GUI is served

- **GIVEN** a server in the state `ready`
- **WHEN** a client sends `POST /api/v1/license/switch-account`
- **THEN** the server answers 409 `conflict`, and it deletes no file and ends no session

#### Scenario: A sign-out with no sign-in

- **GIVEN** no stored sign-in and no license key
- **WHEN** a client sends `POST /api/v1/license/sign-out`
- **THEN** the server answers 200 with the state `signed_out`

### Requirement: The checking state gives the progress of the bundle download

While the server downloads the bundle of Inflexa Pro, the state `checking` MUST carry `download` with `bytes`, the count of bytes that arrived, and `totalBytes`, the size that the bucket declared, or `null` when the bucket declared no usable size. When no download runs, the state `checking` MUST carry no `download`. A progress event that arrives after a different state replaced `checking` MUST NOT change the state. After a licensed answer, `checking` MUST carry `license` with `account`: the email of the signed-in user, the nickname of the license key, or `null` when neither is known. When the download stops after its first byte, the state `failed` MUST carry the `license` and the last `download`. A download that fails before its first byte, and a bundle larger than the byte limit, MUST give a `failed` with no `download`, because the second cannot work on a new try. The next activation MUST download from byte 0.

#### Scenario: A download with a known size

- **GIVEN** a licensed credential, no bundle, and a bucket that declares the size of the archive
- **WHEN** a part of the archive arrived
- **THEN** `GET /api/v1/license` answers `checking` with `download.bytes` at the count of bytes that arrived, and `download.totalBytes` at the declared size

#### Scenario: A download with no known size

- **GIVEN** a bucket that declares no size
- **WHEN** a part of the archive arrived
- **THEN** the state is `checking` with `download.totalBytes` at `null`

#### Scenario: No download

- **WHEN** the server asks Nexus for the license, or it extracts the bundle after the download
- **THEN** the state is `checking` with no `download`

#### Scenario: A late progress event

- **GIVEN** a sign-out before the bucket answers
- **WHEN** the bucket answers, and the download starts
- **THEN** the state stays `signed_out`

#### Scenario: The account of the license

- **GIVEN** a signed-in user with the email `dana@lab.org`, or a license key with the nickname `Lab PC 1`
- **WHEN** the download runs
- **THEN** `checking` carries `license.account` at `dana@lab.org`, or at `Lab PC 1`

#### Scenario: A stopped download

- **GIVEN** a download that stops after 42 MB of 120 MB
- **WHEN** no recorded bundle exists
- **THEN** the state is `failed` with `license` and `download` at the bytes that arrived and the total

### Requirement: The server serves the bundle of Inflexa Pro at /gui/

When the server has a licensed bundle, `GET /gui/<path>` MUST serve the file at `<path>` of the bundle. Each other path under `/gui/` MUST give `index.html`. A path that leaves the bundle MUST get 404: a `..` part, an encoded separator, or a symbolic link to a file outside. An absent path under `/gui/assets/` MUST come from the bundle that the server served before the last update in this process, when that bundle has the file. Else it MUST get 404, because an old tab must not cache `index.html` as an asset. Each file MUST get the content type of its extension and `X-Content-Type-Options: nosniff`.

#### Scenario: A deep link

- **WHEN** a browser requests `/gui/analyses/a1`, and the bundle has no such file
- **THEN** the server answers 200 with `index.html`

#### Scenario: A path that leaves the bundle

- **WHEN** a browser requests `/gui/%2e%2e/license-key`
- **THEN** the server answers 404

#### Scenario: The content type

- **WHEN** a browser requests `/gui/assets/index-a1b2.js`
- **THEN** the response has `Content-Type: text/javascript; charset=utf-8` and `X-Content-Type-Options: nosniff`

#### Scenario: An open tab after a bundle update

- **GIVEN** a tab that loaded `v0.4.0`, and an update in this process that serves `v0.4.1`
- **WHEN** the tab requests `/gui/assets/route-a1b2.js` of `v0.4.0`
- **THEN** the server answers 200 with the file of `v0.4.0`

#### Scenario: An absent asset

- **WHEN** a browser requests `/gui/assets/none-0000.js`, and no served bundle has it
- **THEN** the server answers 404

### Requirement: The bundle responses carry the cache rule and the policy of the page

A file of the bundle under `/gui/assets/` has a hash in its name. It MUST get `Cache-Control: public, max-age=31536000, immutable`. Each other file and `index.html` MUST get `Cache-Control: no-cache`. `index.html`, and every bundle file that is neither `html-frame.html` nor a sandboxed active document type, MUST get a `Content-Security-Policy` whose `default-src` is `'self'`, thus the page and its worker scripts load content of their own origin only. The policy MUST also permit each inline script of `index.html` by its SHA-256. Each CSP lookup MUST capture its cache entry before reading `index.html`, so a bundle swap cannot store the policy of one bundle under another root.

The `script-src` of the policy MUST hold `'wasm-unsafe-eval'`, because the page highlights code with a WebAssembly module. This source lets the page compile WebAssembly. It does not let the page run a text as JavaScript. The policy MUST NOT hold `'unsafe-eval'`.

The policy MUST add only the sources that the app uses: `'unsafe-inline'` for styles, `data:` and `blob:` for images, and `data:` for fonts. The policy MUST hold `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`, and `frame-ancestors 'none'`. The images of the files of an analysis come from the file route of the same origin. The photo of the person (`picture` of `GET /api/v1/me`) is on another host, thus the page shows its fallback for the photo.

#### Scenario: A hashed asset

- **WHEN** a browser requests `/gui/assets/index-a1b2.js`
- **THEN** the response has `Cache-Control: public, max-age=31536000, immutable` and the `Content-Security-Policy` of the bundle that served it

#### Scenario: The page

- **WHEN** a browser requests `/gui/`
- **THEN** the response has `Cache-Control: no-cache` and a `Content-Security-Policy` with `default-src 'self'` and `script-src 'self' 'wasm-unsafe-eval'`

#### Scenario: The page holds no credential

- **WHEN** a browser requests `/gui/` with the session cookie of the server
- **THEN** the request carries no cookie, because the cookie has `Path=/api`, and the page holds no token

#### Scenario: Content of another host

- **WHEN** the page asks for an image, a style, a font, a frame, or a connection of another host
- **THEN** the browser refuses it, because the policy names no other host

### Requirement: The page of the frame for HTML files has its own headers

The bundle can hold the page `html-frame.html` at its root. The app shows an untrusted HTML file of an analysis in this page. `/gui/html-frame.html` MUST give the file of the bundle byte for byte. Its responses to `GET` and `HEAD` with status 200, 206, and 304 MUST carry exactly these values:

- `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: data:; style-src 'unsafe-inline' blob: data:; img-src blob: data:; font-src blob: data:; media-src blob: data:; worker-src blob: data:; form-action 'none'; frame-ancestors 'self'`
- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: no-referrer`
- `X-DNS-Prefetch-Control: off`
- `Cache-Control: no-cache`

The policy MUST NOT hold `allow-same-origin`, thus the page has an origin of its own. The responses MUST NOT carry `X-Frame-Options`, `Cross-Origin-Opener-Policy`, or a second `Content-Security-Policy`. These headers MUST apply to this one path only. Each other HTML file of the bundle, except `index.html`, keeps `Content-Security-Policy: sandbox`.

#### Scenario: The page of the frame

- **WHEN** a browser requests `/gui/html-frame.html`, and the bundle has this file
- **THEN** the response has status 200, the bytes of the file, `Content-Type: text/html; charset=utf-8`, and the headers of this requirement

#### Scenario: The page of the frame did not change

- **WHEN** a browser requests `/gui/html-frame.html` with the current `ETag` in `If-None-Match`
- **THEN** the response has status 304 and the headers of this requirement

#### Scenario: A different form of the path

- **WHEN** a browser requests the page with a double `/`, a last `/`, an encoded letter, or a query
- **THEN** the response is the page of the frame with the headers of this requirement

#### Scenario: A different HTML file

- **WHEN** a browser requests a different HTML file of the bundle, for example `/gui/docs/html-frame.html`
- **THEN** the response has `Content-Security-Policy: sandbox`

#### Scenario: A bundle with no page of the frame

- **WHEN** a browser requests `/gui/html-frame.html`, and the bundle has no such file
- **THEN** the response is `index.html` with its own policy, which has `frame-ancestors 'none'`

### Requirement: A browser signs in with a one-time link

The server MUST let a browser sign in with a one-time link and a session cookie. Then each tab of the server origin can use the API, and no page script holds the bearer token.

- `POST /api/v1/session/nonce` MUST need the bearer token. A request that has only a session cookie MUST get 403 `forbidden`. The route MUST answer 201 with `{nonce, expiresAt}`. The nonce MUST be random, MUST work one time, and MUST expire 60 s after the server makes it.
- `GET /api/v1/session?nonce=<nonce>&next=<path>` MUST need no bearer token and no cookie. Only the method `GET` on exactly the path `/api/v1/session` gets this exception.
- The sign-in route MUST read `next` first. An absent `next` MUST mean `/gui/`. A `next` that is not a path of the server origin MUST get 400 `validation_error`, and the nonce MUST stay usable. A path of the server origin holds only the printable ASCII characters from `!` to `~`. It starts with `/`, its second character is not `/`, and it holds no `\`.
- Then the sign-in route MUST read the nonce. An absent, empty, unknown, used, or expired nonce MUST get 401 `unauthorized`, with a message that tells the person to run `inflexa gui` again. A valid nonce MUST be used up. The server MUST make a new random session secret, set it as the session cookie, and answer 303 with `Location: <next>` and `Cache-Control: no-store`.
- The session cookie MUST hold the session secret, never the bearer token. It MUST be `HttpOnly`, `SameSite=Strict`, and `Path=/api`, and it MUST have no `Max-Age` and no `Expires`. The secret MUST be 32 random bytes in hex. Its name MUST be `inflexa_session_<port>`, where `<port>` is the port that the server bound. Cookies ignore the port, thus the production server and the dev server on one host keep separate cookies. A request that no socket carried, an `app.request()` call of a test, uses the name `inflexa_session`.
- The server MUST keep the nonces and the sessions in memory only. It MUST keep the SHA-256 digest of each nonce and of each session secret, and never the nonce or the secret. It MUST find a presented nonce or secret by its digest.
- The server MUST keep at most 32 nonces that are not used, and at most 32 sessions. Before it counts the nonces, it MUST remove each expired nonce. When a new nonce or session goes past the limit, the one of that kind that the server made first MUST go.
- A session cookie MUST be accepted only when the `Sec-Fetch-Site` header is `same-origin` or `none`. `SameSite=Strict` does not separate the ports of one host, thus this rule refuses a page of a different local port. The Host check accepts each loopback port, thus a request with no `Sec-Fetch-Site` header cannot prove its page either. For a request with no header or a different value, the server MUST ignore the cookie. The bearer token does not depend on this header. Thus such a request with no bearer token gets 401 `unauthorized` with the message for a missing token.
- A session cookie MUST be accepted only when the `Sec-Fetch-Dest` header is `empty`, or when the method is GET and the header is `document`, `iframe`, `image`, `audio`, or `video`. For a request with no header or a different value, the server MUST ignore the cookie. The API gives data to the page, never code or a style of the page.
- A request whose session cookie names an unknown session MUST get 401 `unauthorized`, with a message that tells the person to run `inflexa gui` again. After a restart, the server knows no old session. Thus each old cookie gets this answer.

#### Scenario: The bearer token gets a nonce

- **WHEN** a client sends `POST /api/v1/session/nonce` with the bearer token
- **THEN** the server answers 201 with a nonce and the time at which it expires

#### Scenario: A session cookie cannot get a nonce

- **WHEN** a browser sends `POST /api/v1/session/nonce` with a valid session cookie and no `Authorization` header
- **THEN** the server answers 403 `forbidden`

#### Scenario: The sign-in link sets the cookie and moves to the page

- **GIVEN** a nonce that the server made 10 s ago
- **WHEN** a browser opens `/api/v1/session?nonce=<nonce>&next=/gui/`
- **THEN** the server answers 303 to `/gui/`, and it sets an `HttpOnly`, `SameSite=Strict` cookie named `inflexa_session_<port>` with `Path=/api`

#### Scenario: A nonce works one time

- **GIVEN** a nonce that a browser already used
- **WHEN** a browser opens the sign-in link with the same nonce
- **THEN** the server answers 401 `unauthorized`, and the message names `inflexa gui`

#### Scenario: An expired nonce

- **GIVEN** a nonce that the server made 61 s ago
- **WHEN** a browser opens the sign-in link with that nonce
- **THEN** the server answers 401 `unauthorized`, and it sets no cookie

#### Scenario: A next path of a different origin

- **GIVEN** a valid nonce
- **WHEN** a browser opens the sign-in link with `next=//evil.example/`
- **THEN** the server answers 400 `validation_error`, and the nonce stays usable

#### Scenario: A next path with a control character

- **GIVEN** a valid nonce
- **WHEN** a browser opens the sign-in link with `next=/%09/evil.example`
- **THEN** the server answers 400 `validation_error`, because a browser removes the tab and reads `//evil.example`

#### Scenario: A link with no nonce

- **WHEN** a browser opens `/api/v1/session?next=/gui/`
- **THEN** the server answers 401 `unauthorized`, the message names `inflexa gui`, and the server sets no cookie

#### Scenario: A new sign-in with an old cookie

- **GIVEN** a browser that holds the cookie of a server before its restart
- **WHEN** the browser opens a new sign-in link of the restarted server
- **THEN** the server answers 303, and it sets a new cookie of the same name

#### Scenario: A restart ends each session

- **GIVEN** a browser that signed in, and a server that restarted after that
- **WHEN** the browser sends `GET /api/v1/projects` with its old session cookie
- **THEN** the server answers 401 `unauthorized`, and the message tells the person to run `inflexa gui` again

#### Scenario: A page of a different local port

- **GIVEN** a browser that signed in
- **WHEN** the browser sends a request with the session cookie and `Sec-Fetch-Site: same-site`
- **THEN** the server answers 401 `unauthorized` with the message for a missing token

#### Scenario: The page asks for an API route as code

- **WHEN** the browser sends a request with a valid session cookie, `Sec-Fetch-Site: same-origin`, and `Sec-Fetch-Dest: script` to an API route
- **THEN** the response is 401 `unauthorized`
- **AND** the same request with `Sec-Fetch-Dest: empty` or `image` gets the answer of the route

#### Scenario: A form sends a request to an API route

- **WHEN** the browser sends a POST with a valid session cookie, `Sec-Fetch-Site: same-origin`, and `Sec-Fetch-Dest: document`
- **THEN** the response is 401 `unauthorized`

### Requirement: inflexa gui opens the sign-in link

The CLI MUST register `inflexa gui` in each build channel, as an `instance` command with the agent policy `blocked`. Only a person can run it. The command MUST get a nonce from the server with the bearer token. The command MUST print the link `<server origin>/api/v1/session?nonce=<nonce>&next=/gui/`, and say that the link works one time, within 60 s. Then it MUST open the link in the default browser. The server origin is the base URL of the discovery that gave the nonce. When the open fails, or when the browser setting is `never` (`INFLEXA_BROWSER`, or the config key `browser`), the command MUST say so, and it MUST name the setting. The person can open the printed link.

#### Scenario: The command opens the browser

- **GIVEN** a server that answers
- **WHEN** the person runs `inflexa gui`
- **THEN** the command prints the sign-in link with a new nonce and `next=/gui/`, and it opens the link in the default browser

#### Scenario: No browser opens

- **GIVEN** a host with no command that opens a browser
- **WHEN** the person runs `inflexa gui`
- **THEN** the command prints the sign-in link and says that the open failed, and it exits with code 0

#### Scenario: The agent cannot run the command

- **WHEN** the conversation agent asks `run_inflexa` to run `inflexa gui`
- **THEN** the tool refuses it with the reason of the `blocked` policy, and no nonce is made

### Requirement: inflexa up signs in and boots a failed server again

`inflexa up` MUST make the machine ready for the server: the containers, the proxy, the provider login, and the embedder. It runs the gate of the server boot, but on a terminal it MUST offer the provider sign-in that the boot cannot offer. When the gate fails, the command MUST print the reason, exit with code 1, and send no boot request.

When the gate succeeds, the command MUST read the discovery file. A server whose phase is `setup_required` or `failed` MUST get `POST /api/v1/server/boot`, and the command MUST say that the server boots again. No server, or a server in a different phase, MUST get no request, because a later boot finds the machine ready. `inflexa up` stays a `machine` command, thus it starts no server.

#### Scenario: A sign-in repairs a failed boot

- **GIVEN** a server whose boot failed with the reason `sign_in_required`
- **WHEN** the person runs `inflexa up` in a terminal and signs in
- **THEN** the command sends `POST /api/v1/server/boot`, and the server boots again

#### Scenario: No server runs

- **GIVEN** no server runs
- **WHEN** `inflexa up` succeeds
- **THEN** the command starts no server and sends no boot request

#### Scenario: A sign-in finishes the setup

- **GIVEN** a server in `setup_required` with only `connection` missing, and a saved choice of each agent
- **WHEN** the person runs `inflexa up` in a terminal and signs in
- **THEN** the command sends `POST /api/v1/server/boot`, and the server boots

### Requirement: The settings give the data folder and the server log

The body of `GET` and `PATCH /api/v1/settings` MUST give two absolute paths on the server machine:

- `dataDir`: the data root of inflexa. The database, the logs, and the package store are in it.
- `serverLogPath`: the log file of a background server of this build channel. `inflexa server logs` reads the same file.

The two paths come from the data root. The `sqlite-connection` spec gives the sources of the data root. The paths MUST be absolute. A relative data home MUST be ignored, as the XDG Base Directory specification says, and the paths then use the default data home under the home folder.

A `PATCH` body cannot change the two paths. The server MUST ignore them in a `PATCH` body.

#### Scenario: The settings name the data folder

- **WHEN** a client sends `GET /api/v1/settings`
- **THEN** `dataDir` is the absolute path of the data root
- **AND** `serverLogPath` is the absolute path of the server log of this build channel

#### Scenario: A patch does not move the data folder

- **WHEN** a client sends `PATCH /api/v1/settings` with `{ "telemetry": true, "dataDir": "/tmp/x" }`
- **THEN** the server saves `telemetry`, and the answer gives the same `dataDir` as before

### Requirement: The server gives the sandbox readiness of the machine

`GET /api/v1/sandbox` MUST give the parts of the sandbox readiness that do not depend on an analysis:

- `image`: the state of the configured sandbox image in the container engine, with the type of `image` in `GET {A}/sandbox-readiness`
- `store`: the state of the content of the package store, with the type of `store` in `GET {A}/sandbox-readiness`
- `catalogFarmPresent`: true when the catalog farm exists. It is equal to `farm.catalogPresent` of `GET {A}/sandbox-readiness`.

The read MUST change no state. It MUST NOT pull an image, write the configuration, or clear a recorded failure of a farm composition. It MUST NOT change a transfer row or a flight row. The route MUST answer when the runtime did not boot. The engine read can take more than 10 s, thus the route MUST lift the idle timeout of the connection.

A container engine that does not answer is a state of `image`, not an error of the route. The route MUST answer 200 with `image.state` `engine_error` and the message of the engine.

#### Scenario: A machine with no sandbox image

- **GIVEN** a container engine that does not hold the published sandbox image, an installed package store, and no catalog farm
- **WHEN** a client sends `GET /api/v1/sandbox`
- **THEN** the server answers 200 with `image.state` `absent`, `store` `installed`, and `catalogFarmPresent` `false`

#### Scenario: The machine read leaves the farm failure

- **GIVEN** a recorded failure of the farm composition of analysis `a1`
- **WHEN** a client sends `GET /api/v1/sandbox`, and then sends `GET /api/v1/analyses/a1/sandbox-readiness`
- **THEN** the readiness of `a1` gives the failure in `farm.failure`

#### Scenario: An engine that does not answer

- **GIVEN** a container engine that does not answer
- **WHEN** a client sends `GET /api/v1/sandbox`
- **THEN** the server answers 200 with `image.state` `engine_error` and the message of the engine

### Requirement: The server gives the home folder and the entries of a folder

`GET /api/v1/fs/home` MUST give `{path}`, the canonical path of the home folder of the OS user that runs the server. When the server cannot resolve the home folder, it MUST give the home path as the operating system gives it.

`GET /api/v1/fs/list?path=<absolute path>` MUST give the entries of one folder in the list shape, with the key `entries`. The response MUST also give `folder: {path, readable}`. `folder.path` is the canonical path of the folder, with each symbolic link resolved. `folder.readable` is the verdict of the mode bits and the owner ids for the server user.

Each entry MUST give these fields:

- `name`, and `path`: the canonical folder path joined with the name
- `type`: `file`, `folder`, or `symlink`, from the folder read. Each other type of entry is `file`.
- `kind`: the kind of the file from the kind map of the file system routes. It is `null` for a folder, for a link whose `targetKind` is `folder`, and for a name that the map does not know.
- `language`: the highlighter language of the file from the map of the file system routes. It is `null` for a folder and for a link whose `targetKind` is `folder`. It is `text` for a name that the map does not know.
- `link`: `null` for an entry that is not a link. For a link, it is `{target, broken, targetKind}`:
  - `target`: the text that the link stores, or `null` when the server cannot read it
  - `broken`: true when the read of the target fails with `ENOENT` or `ENOTDIR` (the target does not exist), or with `ELOOP` (the chain of links loops). Each other failure, for example `EACCES`, gives `false`.
  - `targetKind`: `file` or `folder`, or `null` when the server cannot read the target
- `size`: the size in bytes of a file, or `null` for a folder
- `modifiedAt`: the time of the last change, as an ISO 8601 string
- `mode`: the permission bits
- `readable` and `writable`: the verdict of the mode bits and the owner ids for the server user
- `hidden`: true when the name starts with `.`
- `itemCount`: for a folder and for a link whose `targetKind` is `folder`, the count of the names in that folder. The count obeys the `hidden` value of the request. Thus it is equal to the `total` of a list of that folder with the same value. It is `null` for each other entry, and for a folder that the server cannot read.
- `isSource`: true when the entry is an item of the Local files source of the project of the analysis of `analysisId`, or is inside a folder item. The server compares the path of the entry with the stored path of each item, with the separator of its form. A file item marks only its own path. A folder item marks its own path and each path inside it, with a boundary-safe test: `/a/bc` is not inside `/a/b`. A path inside a folder item with a segment below the item that starts with a dot is not in the source, and it is not marked, because the pass of the source leaves it out. The metadata files of a Zarr store of version 2, which the pass keeps, are marked, and a folder or a link with such a name is not. Thus the workspace of an analysis whose folder is also a folder item is not marked.
- `origin`: `{runId, stepId}` of the step that wrote the file, from the artifact ledger of the analysis of `analysisId`. It is `null` when the ledger has no row for the path, or when its row has no run or no step. It is also `null` for a path outside the workspace folder of the analysis.
- `dataset`: `{kind, files, sizeBytes, otherFiles}` of a folder that the harness knows as one dataset, from its items: the items of the source that holds the folder, or those of the analysis of `analysisId` for a folder of its workspace. `kind` is `zarr`, `10x`, or `dicom`. `files` is the count of the files of the dataset, and `otherFiles` is true when the folder holds a file that is not one of them. It is `null` for each other entry, and without `analysisId`.

Without `analysisId`, each `isSource` MUST be false, and each `origin` and each `dataset` MUST be `null`. Thus one route serves the picker of an analysis and the folder browser of a new analysis.

For a link, `size`, `modifiedAt`, `mode`, `readable`, and `writable` MUST describe the target. A fact that the server cannot read MUST be `null`, and the entry MUST stay in the list. `folder.readable` MUST be `null` when the server cannot read the facts of the folder. On a platform with no POSIX user ids, `mode`, `readable`, `writable`, and `folder.readable` MUST be `null`.

The sort MUST use the type from the folder read: each `folder` first, then each other entry. Each group MUST be in case-insensitive name order, with a fixed order for two names that differ only in case. Thus a link to a folder sorts with the files.

The list MUST hide each hidden entry. The query value `hidden=true` MUST show them. `total` MUST count the entries after this filter.

The query value `namePrefix` MUST select the entries whose name starts with the prefix, with no regard to case. A hidden entry MUST come back only when the prefix starts with a dot. With a non-empty prefix, `hidden` does not change which entries come back. An absent or empty `namePrefix` is no prefix, and the hidden rule of the request applies. `total` MUST count the entries after the prefix filter.

The list MUST take the paging values of the other lists. The server MUST read the facts, the item count, the input mark, and the origin only for the entries of the page. It MUST read the facts and the item counts in a queue of fixed width.

The server MUST read the sources of the project and locate the workspace folder at most one time for each request. It MUST send at most one read of the artifact ledger for each page. It MUST send no ledger read when no entry of the page is inside the workspace folder.

The server MUST read the artifact ledger only when the runtime boot is ready. Before that, each `origin` and each `dataset` MUST be `null`, and the list MUST still answer. A failed ledger read MUST give `null` for each `origin`, and the list MUST still answer. A failed read of the sources or of the workspace folder of the analysis in the database of the server MUST give 500 `internal_error`.

The server MUST run each read of the list off the event loop. A folder on a hung mount MUST stop only its own request.

#### Scenario: The home folder

- **WHEN** a client sends `GET /api/v1/fs/home`
- **THEN** the server answers 200 with the canonical path of the home folder of the server user in `path`

#### Scenario: A home folder behind a link

- **GIVEN** a server user whose home path holds a symbolic link
- **WHEN** a client sends `GET /api/v1/fs/home`
- **THEN** `path` is the real path of the home folder, with each link resolved

#### Scenario: A folder lists folders first

- **GIVEN** a folder that holds the folder `beta`, the files `alpha.txt` and `Zeta.txt`, and the file `.env`
- **WHEN** a client lists the folder
- **THEN** the entries are `beta`, `alpha.txt`, and `Zeta.txt`, in this order, and `total` is 3
- **AND** `beta` has the type `folder`, the kind `null`, and a `null` size
- **AND** `alpha.txt` has the kind `doc`, its size, its time, its mode, and `readable` true

#### Scenario: The hidden entries show on request

- **GIVEN** the same folder
- **WHEN** a client lists it with `hidden=true`
- **THEN** the entries include `.env` with `hidden` true, and `total` is 4

#### Scenario: A link gives its target

- **GIVEN** a folder that holds a link `data` to a folder, and a link `gone` to a path that does not exist
- **WHEN** a client lists the folder
- **THEN** `data` has the type `symlink`, its stored target, `broken` false, `targetKind` `folder`, and the kind `null`
- **AND** `gone` has `broken` true, `targetKind` `null`, and `null` facts
- **AND** both links sort after each `folder` entry

#### Scenario: A page of a large folder

- **GIVEN** a folder that holds 250 files
- **WHEN** a client lists it with `page=1` and `perPage=100`
- **THEN** the entries are the 101st to the 200th entry of the sort, `total` is 250, and `hasMore` is true

#### Scenario: The canonical path of a folder

- **GIVEN** a link `l` to a folder `f`
- **WHEN** a client lists the path of `l`
- **THEN** `folder.path` is the canonical path of `f`, and the path of each entry starts with it

#### Scenario: The item count of a folder

- **GIVEN** a folder that holds the folder `sub` with the files `a.csv` and `.hidden`, and the file `b.csv`
- **WHEN** a client lists the folder
- **THEN** `sub` has `itemCount` 1, and `b.csv` has `itemCount` `null`
- **AND** with `hidden=true`, `sub` has `itemCount` 2

#### Scenario: A folder that the server cannot read

- **GIVEN** a folder that holds the folder `locked` with mode 000, and a server that does not run as root
- **WHEN** a client lists the folder
- **THEN** `locked` stays in the list with `itemCount` `null`

#### Scenario: A name prefix

- **GIVEN** a folder that holds `Counts.csv`, `counts-raw.csv`, `meta.json`, and `.counts`
- **WHEN** a client lists it with `namePrefix=cou`
- **THEN** the entries are `counts-raw.csv` and `Counts.csv`, in the order of the sort, and `total` is 2

#### Scenario: A name prefix with a dot

- **GIVEN** the same folder
- **WHEN** a client lists it with `namePrefix=.c` and no `hidden`
- **THEN** the one entry is `.counts`

#### Scenario: No analysis

- **GIVEN** a folder that is an item of the source of the project of analysis `a1`, with a file that a step of `a1` wrote
- **WHEN** a client lists the folder with no `analysisId`
- **THEN** each entry has `isSource` false and `origin` `null`

#### Scenario: A declared input folder

- **GIVEN** analysis `a1` whose project has the folder item `/data/study`
- **WHEN** a client lists `/data` with `analysisId=a1`
- **THEN** the entry `study` has `isSource` true, and the entry `study-old` has `isSource` false
- **AND** a list of `/data/study` with `analysisId=a1` gives `isSource` true for each entry

#### Scenario: A workspace inside a folder item

- **GIVEN** analysis `a1` with the workspace `/data/study/.inflexa/analyses/study`, whose project has the folder item `/data/study`
- **WHEN** a client lists the workspace with `analysisId=a1`
- **THEN** each entry has `isSource` false
- **AND** a list of `/data/study` with `analysisId=a1` gives `isSource` true for `counts.csv`

#### Scenario: The step that wrote a file

- **GIVEN** analysis `a1` whose workspace folder is `<W>`, and the ledger row `runs/r1/s1/output/de.csv` of run `r1` and step `s1`
- **WHEN** a client lists `<W>/runs/r1/s1/output` with `analysisId=a1`, after the runtime boot is ready
- **THEN** the entry `de.csv` has `origin` `{runId: "r1", stepId: "s1"}`
- **AND** an entry with no ledger row has `origin` `null`

#### Scenario: One ledger read for each page

- **GIVEN** analysis `a1`, and a folder of its workspace that holds 150 files
- **WHEN** a client lists the folder with `analysisId=a1` and `perPage=100`
- **THEN** the server sends one ledger read with the 100 relative paths of the page

#### Scenario: A folder outside the workspace

- **GIVEN** analysis `a1`, and a folder outside its workspace folder
- **WHEN** a client lists the folder with `analysisId=a1`
- **THEN** the server sends no ledger read, and each `origin` is `null`

#### Scenario: The origin before the runtime boot is ready

- **GIVEN** analysis `a1`, and a server whose runtime boot is not ready
- **WHEN** a client lists a folder of the workspace of `a1` with `analysisId=a1`
- **THEN** the server answers 200, and each `origin` is `null`

#### Scenario: A folder that is a dataset

- **GIVEN** an analysis whose project has the source folder `data/` with the Zarr store `cells.zarr` of 501 files, and a pass and a refresh of the facts that ended
- **WHEN** a client lists `data/` with the `analysisId`
- **THEN** the entry `cells.zarr` has `type` `folder` and `dataset` with the kind `zarr`, 501 files, and `otherFiles` false
- **AND** each other entry has `dataset` `null`

### Requirement: The folder list refuses a bad path with a named error

The list route MUST answer 400 `validation_error` when `path` is absent, is not absolute, or holds a NUL byte. It MUST also answer 400 `validation_error` when `hidden` is present and is not `true` or `false`. It MUST answer 404 `not_found` when the folder does not exist. It MUST answer 400 `validation_error` when the path names a file. Each other failure of the folder read MUST give 403 `forbidden`. The message MUST name the cause, and `details.code` MUST hold the error code of the operating system, for example `EACCES`.

#### Scenario: No path

- **WHEN** a client sends `GET /api/v1/fs/list` with no `path`
- **THEN** the server answers 400 `validation_error`

#### Scenario: A relative path

- **WHEN** a client sends `GET /api/v1/fs/list?path=data`
- **THEN** the server answers 400 `validation_error`

#### Scenario: An absent folder

- **WHEN** a client lists an absolute path that does not exist
- **THEN** the server answers 404 `not_found`

#### Scenario: A path that names a file

- **WHEN** a client lists the absolute path of a file
- **THEN** the server answers 400 `validation_error`

#### Scenario: An unreadable folder

- **GIVEN** a folder whose mode is 000, and a server that does not run as root
- **WHEN** a client lists the folder
- **THEN** the server answers 403 `forbidden`, the message names the denied permission, and `details.code` is `EACCES`

### Requirement: The file system routes read each path with no root limit

Each route under `/api/v1/fs` MUST take each path as an absolute path. The client MUST expand `~` with the home path before it sends a path. The server MUST remove each `.` and `..` segment of a path as text, before it resolves a symbolic link. Each path that a route gives MUST be absolute, with each symbolic link of its folders resolved. The one exception is `link.target` of a list entry, because it is the text that the link stores. The server MUST change a path to a relative path only inside its own code.

The routes MUST NOT limit a path to a root, except a read whose client names a folder with `within`. One rule for the links of an analysis applies to a preview, to a read, and to a list with an `analysisId`. A person can browse and preview each place on the machine. The routes give what the same OS user can read with `ls -l` and `cat`. The routes MUST NOT write to the disk, with three exceptions. The guard of `analysisId` writes the lock file of the instance lock. The routes of the pins and of the recent files write their rows in the database of the server. `POST /api/v1/fs/folders` makes one empty folder for the picker. This write is permitted because it cannot change or remove data. The folder list, the recent-file read, and the input entries of the places read read the artifact ledger through the harness runtime for `origin` only. The places read also reads the run ledger, for the runs of an analysis only. Each route MUST answer while the boot of the runtime is not ready.

#### Scenario: A folder outside each analysis

- **WHEN** a client lists `/` before the runtime boot is ready
- **THEN** the server answers 200 with the entries of `/`, and no entry carries the content of a file

#### Scenario: A file outside each analysis

- **GIVEN** a file outside each workspace and outside each declared input
- **WHEN** a client reads the absolute path of the file before the runtime boot is ready
- **THEN** the server answers 200 with the bytes of the file

#### Scenario: A path with a parent segment

- **GIVEN** the file `/data/study/counts.csv`
- **WHEN** a client reads `/data/study/raw/../counts.csv`
- **THEN** the server answers 200 with the bytes of `/data/study/counts.csv`

#### Scenario: A pin writes a row and no file

- **WHEN** a client pins the folder `/data/study`
- **THEN** the database of the server holds the pin, and no file or folder on the disk changes

### Requirement: The server searches the files of a project

`GET /api/v1/projects/:projectId/files/search` takes the id or the name of a project, as the other routes of a project. It MUST search the files that the local person can read in the project: the files of its analyses and of its Local files. It MUST use `searchReadableFiles` of the harness with the scope of the project. The query values are:

- `q`: the text, 1 to 500 characters after the trim.
- `by`: `words` or `meaning`, required.
- `limit`: 50 when it is absent or is no whole number. A value outside 1 to 50 MUST give the nearest limit.
- `cursor`: the `nextCursor` of the page before, only with `by=words`.

The answer MUST be `{hits, unread, namesOnly, nextCursor}`. `unread` MUST hold each index root of the project whose files the search did not have, with the reason `not_indexed`, `indexing`, or `failed`, also when there is no hit. `namesOnly` MUST hold the id and the name of each index root that the search read by name and path only. The local app protects no index root, thus the list is empty.

With `by=words`, the server MUST make no model call. With `by=meaning`, it MUST make one embedding of the text with the configured embedder, and no other model call. It MUST then give only the hits that no word of the text found, at most `limit`, thus `why` is empty and `nextCursor` is `null`. The search MUST get the lowest similarity of the embedder, or no value when the embedder has none.

#### Scenario: A search by words

- **GIVEN** an output `counts.csv` of an analysis of the project
- **WHEN** a client searches for `counts` with `by=words`
- **THEN** the hit has the owner with the name of the analysis, the entry, and a `why` that marks the word
- **AND** the server makes no embedding

#### Scenario: The next page

- **GIVEN** more matches by words than `limit`
- **WHEN** a client sends `nextCursor` as `cursor`
- **THEN** the answer gives the matches after the first page

#### Scenario: A search by meaning

- **GIVEN** a file whose note is near the text, and a file whose name holds a word of the text
- **WHEN** a client searches with `by=meaning`
- **THEN** the answer holds only the first file, with an empty `why`, and `nextCursor` is `null`
- **AND** the server makes one embedding

#### Scenario: An index root that was not indexed

- **GIVEN** a project whose Local files have no index
- **WHEN** a client searches and nothing matches
- **THEN** `hits` is empty, and `unread` names the index root with the reason `not_indexed`

#### Scenario: An index root that was read by name only

- **GIVEN** a search that names an index root in `namesOnly`
- **WHEN** a client searches
- **THEN** the answer has the id and the name of the index root in `namesOnly`

### Requirement: A hit of the search gives the path of its file

Each hit MUST have `path`, the absolute path that `GET /api/v1/fs/read` takes, or `null`. For a file of an analysis it is the workspace folder of that analysis, at the last place that the server knows, with the entry. For a file of the Local files it is the file of the person, and it MUST NOT be a staged copy. The server MUST NOT read the disk to make sure that the file exists.

`path` MUST be `null` for a group, for a dimension, for a file whose item left the project, and for an analysis that has no known folder. Such a hit MUST stay in the answer.

#### Scenario: A file in a folder of the Local files

- **GIVEN** the folder `/data/study` in the Local files, with the file `raw/counts.csv`
- **WHEN** a search finds that file
- **THEN** its `path` is `/data/study/raw/counts.csv`

#### Scenario: An output

- **GIVEN** an output `runs/r1/de/output/de.csv` of an analysis with the workspace folder `<W>`
- **WHEN** a search finds that output
- **THEN** its `path` is `<W>/runs/r1/de/output/de.csv`

#### Scenario: An item that left the project

- **GIVEN** a file of an item that the person removed after the last index
- **WHEN** a search finds that file
- **THEN** the hit is in the answer, and its `path` is `null`

#### Scenario: A group

- **WHEN** a search finds a group of files
- **THEN** its `path` is `null`, and `facts` gives its name and its count of files

### Requirement: The search of a project refuses with a named error

The route MUST answer:

- 404 `not_found` when no project has the id or the name
- 400 `validation_error` for a `q` that is absent, empty after the trim, or longer than 500 characters, a `q` with more than 16 words, an unknown or absent `by`, a cursor that is not valid, and a cursor with `by=meaning`
- 503 `unavailable` with the phase of the boot while the runtime is not ready
- 503 `embedding_unavailable` for `by=meaning` when the embedding fails, gives no vector, or does not come in 20 s. At the end of the 20 s, the server MUST end the request of the embedding. The server MUST NOT give the hits by words in its place
- 500 `internal_error` for a failed read, and for a project with more analyses than the harness searches

#### Scenario: A text that is not correct

- **WHEN** a client sends an empty `q`, a `q` of 501 characters, or a `q` with 17 words
- **THEN** the server answers 400 `validation_error`

#### Scenario: An unknown project

- **WHEN** a client searches a project that does not exist
- **THEN** the server answers 404 `not_found`

#### Scenario: The embedding fails

- **GIVEN** an embedder that gives an error, no vector, or no answer in 20 s
- **WHEN** a client searches with `by=meaning`
- **THEN** the server answers 503 `embedding_unavailable`
- **AND** the same search with `by=words` gives its hits

#### Scenario: The embedding is too slow

- **WHEN** a client searches with `by=meaning`, and the embedding does not come in 20 s
- **THEN** the server ends the request of the embedding and answers 503 `embedding_unavailable`

#### Scenario: A cursor with a search by meaning

- **WHEN** a client sends a `cursor` with `by=meaning`
- **THEN** the server answers 400 `validation_error`, and it makes no embedding

### Requirement: The server gives the bytes of a file at an absolute path

`GET /api/v1/fs/read?path=<absolute path>` MUST give the bytes of the file at the path. The path can name each file of the machine: a file of a workspace, a file of a declared input, or a file outside each analysis. The query value `analysisId` MUST NOT change which file the route reads. It adds only the rule for the links of an analysis.

The server MUST do these steps:

- It removes each `.` and `..` segment of the path as text.
- It resolves each symbolic link of the path, and gets the real path of the file. Thus a link gives the bytes of its target.
- It reads the bytes from the real path. A symbolic link that replaces the last part of the real path after this resolve MUST NOT give the bytes of its target.

The response MUST have these headers:

- `Content-Type` from the extension of the last part of the requested path, or `application/octet-stream` for an extension that the server does not know
- `X-Content-Type-Options: nosniff`
- `Accept-Ranges: bytes`
- `ETag`: a tag that changes when the size or the time of the last change of the file changes
- `Cache-Control: no-cache`, thus a browser asks again with the tag before it uses a copy
- `Content-Length`

The server MUST give a protein structure file a type of its format, thus a client can tell a structure from other data. A text format MUST get a `text/` type, thus a browser can show it. The types are:

| Extension | `Content-Type` |
| --- | --- |
| `.pdb`, `.ent` | `text/x-pdb; charset=utf-8` |
| `.cif`, `.mmcif` | `text/x-mmcif; charset=utf-8` |
| `.bcif` | `application/x-bcif` |

A type that a browser runs as a document with script MUST also get `Content-Security-Policy: sandbox`. These types are HTML, XHTML, SVG, and XML. Thus a script in such a file cannot use the session of the browser on the origin of the server. Without this header, a script in a file can read each file on the machine through this route.

The query value `download=1` MUST add `Content-Disposition: attachment` with the last part of the requested path as the file name.

A request whose `If-None-Match` names the current tag, or `*`, MUST get 304 with no body.

A `Range` header with one range of the unit `bytes` MUST give that part of the file with 206 and `Content-Range`. The forms are `bytes=<first>-<last>`, `bytes=<first>-`, and `bytes=-<count of last bytes>`. A `<last>` past the end of the file means the end of the file.

A range that starts at or after the size of the file MUST get 416 `range_not_satisfiable` with `Content-Range: bytes */<size>`. The server MUST ignore a `Range` header that holds more than one range, a different unit, or a bad form. It then gives the full file with 200. An `If-Range` header that does not name the current tag MUST also make the server ignore the `Range` header.

A `HEAD` request MUST get the same status and headers as the `GET`, and no body.

The server MUST stream the body from the open file, and it MUST NOT read a whole file into memory. It MUST run each disk operation of the route off the event loop. A file on a hung mount MUST stop only its own request. The route MUST lift the idle timeout of its connection. This rule does not cover the guard of `analysisId`. That guard reads the database and takes the lock as the guard of each `{A}` route does.

A read that fails after the server sent the status MUST end the body with an error, and the server MUST close the file. The client then gets fewer bytes than `Content-Length`, and it cannot read the cut body as complete.

The route accepts the bearer token or the session cookie of a browser sign-in, as each route under `/api/` does.

#### Scenario: A figure of a run

- **GIVEN** a browser that signed in, and the file `runs/R/A/figures/volcano.png` in the workspace `<W>` of analysis `a1`
- **WHEN** the browser sends `GET /api/v1/fs/read?path=<W>/runs/R/A/figures/volcano.png&analysisId=a1` with its session cookie
- **THEN** the server answers 200 with the bytes of the file, `Content-Type: image/png`, `X-Content-Type-Options: nosniff`, and an `ETag`

#### Scenario: A file of a declared input

- **GIVEN** a declared input folder `/data/study`, outside the workspace, that holds `counts.csv`
- **WHEN** a client reads the absolute path `/data/study/counts.csv`
- **THEN** the server answers 200 with the bytes of the file

#### Scenario: A file outside the analysis

- **GIVEN** analysis `a1`, and the file `/tmp/notes.txt` outside its workspace and outside each of its declared inputs
- **WHEN** a client sends `GET /api/v1/fs/read?path=/tmp/notes.txt&analysisId=a1`
- **THEN** the server answers 200 with the bytes of the file

#### Scenario: A link gives the bytes of its target

- **GIVEN** a symbolic link `/data/latest.csv` to the file `/data/run7.csv`
- **WHEN** a client reads `/data/latest.csv`
- **THEN** the server answers 200 with the bytes of `/data/run7.csv` and `Content-Type: text/csv`

#### Scenario: A part of a file

- **GIVEN** a file of 1000 bytes
- **WHEN** a client reads it with `Range: bytes=0-99`
- **THEN** the server answers 206 with `Content-Range: bytes 0-99/1000` and the first 100 bytes

#### Scenario: A range past the end of the file

- **GIVEN** a file of 1000 bytes
- **WHEN** a client reads it with `Range: bytes=1000-`
- **THEN** the server answers 416 `range_not_satisfiable` with `Content-Range: bytes */1000`

#### Scenario: An unchanged file

- **GIVEN** a client that got a file and its `ETag`
- **WHEN** the client reads the same file with `If-None-Match` set to that tag, and the file did not change
- **THEN** the server answers 304 with no body

#### Scenario: A changed file

- **GIVEN** a client that got a file and its `ETag`
- **WHEN** a run writes the file again with a different size, and the client reads it with `If-None-Match` set to the old tag
- **THEN** the server answers 200 with the new bytes and a different `ETag`

#### Scenario: A download

- **WHEN** a client reads `<W>/runs/R/A/output/de.csv` with `download=1`
- **THEN** the response has `Content-Disposition: attachment` with the file name `de.csv`

#### Scenario: An HTML file runs in a sandbox

- **WHEN** a client reads an HTML file
- **THEN** the response has a `text/html` content type and `Content-Security-Policy: sandbox`

#### Scenario: An SVG file runs in a sandbox

- **WHEN** a client reads an SVG file
- **THEN** the response has an `image/svg+xml` content type and `Content-Security-Policy: sandbox`

#### Scenario: A HEAD request

- **WHEN** a client sends `HEAD` for a file
- **THEN** the server answers 200 with the headers of the `GET`, and no body

#### Scenario: A protein structure file gets the type of its format

- **WHEN** a client reads a file with each of the extensions `.pdb`, `.ent`, `.cif`, `.mmcif`, and `.bcif`
- **THEN** each response has the `Content-Type` that the table gives for the extension, and no `Content-Security-Policy`

### Requirement: The read route refuses a bad request with a named error

The read route MUST give these errors before it sends a status of success:

- 400 `validation_error` when `path` is absent or empty, is not absolute, or holds a NUL byte
- 400 `validation_error` when `download` is present and is not `1`
- 404 `not_found` when the path does not exist. A symbolic link to a path that does not exist also gets 404. A loop of symbolic links, and a path with a part that is not a folder, also get 404.
- 400 `validation_error` when the path names a folder, or a different entry that is not a regular file. A platform can fail the real path of a socket. Then the socket gets 403 by the last rule.
- 403 `forbidden` when a symbolic link replaces the last part of the real path after the server resolved it
- 403 `forbidden` for each other failure of the resolve, of the open, or of the facts of the file. The message names the cause, and `details.code` holds the error code of the operating system.

The errors of the query value `analysisId` come from the guard of the file system routes.

#### Scenario: No path

- **WHEN** a client sends `GET /api/v1/fs/read` with no `path`
- **THEN** the server answers 400 `validation_error`

#### Scenario: A relative path

- **WHEN** a client sends `GET /api/v1/fs/read?path=runs/R/A/figures/volcano.png`
- **THEN** the server answers 400 `validation_error`

#### Scenario: A path that does not exist

- **WHEN** a client reads an absolute path that does not exist
- **THEN** the server answers 404 `not_found`

#### Scenario: A folder

- **WHEN** a client reads the absolute path of a folder
- **THEN** the server answers 400 `validation_error`

#### Scenario: An unreadable file

- **GIVEN** a file whose mode is 000, and a server that does not run as root
- **WHEN** a client reads the file
- **THEN** the server answers 403 `forbidden`, and `details.code` is `EACCES`

### Requirement: A read stays within the folder that the client names

`GET /api/v1/fs/read` MUST take the optional query value `within`, the absolute path of a folder. The server MUST remove each `.` and `..` segment of it as text, and it MUST resolve each symbolic link of it. With the value, the path MUST be in that folder as text, and the real path of the file MUST be in the real path of the folder, at any depth. Otherwise the server MUST answer 403 `forbidden`, and the response holds no byte of the file. The server MUST compare the text before it reads the disk, thus the answer for a path outside the folder does not tell whether the path exists. A link below the folder that stays below it MUST open.

A value that is empty, is not absolute, or holds a NUL byte MUST get 400 `validation_error`. An absent `within` MUST NOT limit the read. An absent file below the folder MUST get 404 `not_found`, also when the folder is absent. A value that names a file admits only that file.

With an `analysisId` too, the rule for the links of an analysis MUST also apply, and its refusal comes first. The server MUST open the path that it checked. A link that comes into this path after the check MUST NOT give a byte of its target.

#### Scenario: A file below the folder

- **GIVEN** the file `/data/report/images/plot.png`
- **WHEN** a client reads it with `within=/data/report`
- **THEN** the server answers 200 with the bytes of the file

#### Scenario: A link that leads outside the folder

- **GIVEN** a link `/data/report/plot.png` to a file outside `/data/report`
- **WHEN** a client reads the link with `within=/data/report`
- **THEN** the server answers 403 `forbidden`, and the response holds no byte of the target

#### Scenario: A link to a different folder of the project

- **GIVEN** a link in the folder of a report to a file of the Local files of the project
- **WHEN** a client reads the link with the `analysisId`, and with the folder of the report as `within`
- **THEN** the server answers 403 `forbidden`

#### Scenario: A path outside the folder

- **WHEN** a client reads `/data/report/../notes.txt` or `/data/report-2/plot.png` with `within=/data/report`
- **THEN** the server answers 403 `forbidden`

#### Scenario: A path outside the folder tells nothing

- **WHEN** a client reads an existing file, an absent file, and a file below an unreadable folder, each outside `/data/report`, with `within=/data/report`
- **THEN** each answer is the same 403 `forbidden`

#### Scenario: A folder behind a link

- **GIVEN** a link `/data/latest` to the folder `/data/report`
- **WHEN** a client reads `/data/latest/images/plot.png` with `within=/data/latest`
- **THEN** the server answers 200 with the bytes of the file

#### Scenario: An absent file below the folder

- **WHEN** a client reads a path below the folder that does not exist
- **THEN** the server answers 404 `not_found`

#### Scenario: A folder that is not absolute

- **WHEN** a client reads a file with an empty `within`, or with `within=report`
- **THEN** the server answers 400 `validation_error`, and `details.fieldErrors` names `within`

### Requirement: A file system route guards the analysis of its query value

Each route under `/api/v1/fs` MUST take the optional query value `analysisId`, and it MUST guard the analysis that the value names. An absent or empty value names no analysis. Then the route takes no instance lock.

With a value, the server MUST do the steps of the guard of each route under `/api/v1/analyses/:analysisId`, before the route reads the disk:

- It answers 404 `not_found` when no analysis has the id.
- It takes the instance lock of the analysis at the first request for that analysis, and it holds the lock until it exits.
- It answers 409 `locked` with `details.holderPid` when a different live process holds the lock.

A route that a later change adds under `/api/v1/fs` MUST get the same guard.

#### Scenario: An unknown analysis on a read

- **WHEN** a client sends `GET /api/v1/fs/read?path=<the absolute path of a file>&analysisId=nope`, and no analysis has the id `nope`
- **THEN** the server answers 404 `not_found`, and it reads no byte of the file

#### Scenario: An unknown analysis on a list

- **WHEN** a client sends `GET /api/v1/fs/list?path=/&analysisId=nope`, and no analysis has the id `nope`
- **THEN** the server answers 404 `not_found`

#### Scenario: An analysis that a different process holds

- **GIVEN** a different live process that holds the instance lock of analysis `a1`
- **WHEN** a client sends `GET /api/v1/fs/list?path=/&analysisId=a1`
- **THEN** the server answers 409 `locked` with the pid of the holder

#### Scenario: A known analysis

- **GIVEN** analysis `a1`, and no other process that holds its instance lock
- **WHEN** a client reads a file with `analysisId=a1`
- **THEN** the server answers 200, and it holds the instance lock of `a1`

#### Scenario: No analysis

- **WHEN** a client sends `GET /api/v1/fs/list?path=/` with no `analysisId`, or with an empty `analysisId`
- **THEN** the server answers 200, and it takes no instance lock

### Requirement: The file system routes take the kind of a file from its extension

The server MUST hold one map from the extension or the name of a file to the kind and the highlighter language of the file. Each route that gives the kind or the language of a file MUST use this map, thus a client keeps no map of its own. Each language MUST be a language id of the shiki highlighter, or `text`. The map is:

| Kind | Language | Extensions and names |
| --- | --- | --- |
| `table` | `text` | `xlsx`, `xls`, `parquet` |
| `table` | `csv` | `csv` |
| `table` | `tsv` | `tsv`, `tab` |
| `figure` | `text` | `png`, `jpg`, `jpeg`, `gif`, `webp` |
| `figure` | `xml` | `svg` |
| `code` | `python` | `py`, `smk`, the name `Snakefile` |
| `code` | `r` | `r` |
| `code` | `json` | `ipynb` |
| `code` | `bash` | `sh`, `bash`, `zsh`, `sbatch`, `slurm` |
| `code` | `awk` | `awk` |
| `code` | `perl` | `pl`, `pm`, `t` |
| `code` | `julia` | `jl` |
| `code` | `matlab` | `m` |
| `code` | `sql` | `sql` |
| `code` | `nextflow` | `nf`, the name `nextflow.config` |
| `code` | `groovy` | `groovy` |
| `code` | `text` | `wdl`, `mod`, `pro`, `v` |
| `code` | `yaml` | `cwl`, `yaml`, `yml` |
| `code` | `stata` | `do` |
| `code` | `sas` | `sas` |
| `code` | `jinja` | `j2`, `jinja` |
| `code` | `make` | `mk`, the name `Makefile` |
| `code` | `docker` | the names `Dockerfile` and `Containerfile` |
| `code` | `toml` | `toml` |
| `code` | `ini` | `ini`, `cfg` |
| `code` | `dotenv` | the name `.env` |
| `code` | `gnuplot` | `gp` |
| `code` | `c` | `c`, `h` |
| `code` | `cpp` | `cpp`, `cc`, `hpp` |
| `code` | `rust` | `rs` |
| `code` | `go` | `go` |
| `code` | `java` | `java` |
| `code` | `javascript` | `js`, `mjs`, `cjs` |
| `code` | `jsx` | `jsx` |
| `code` | `typescript` | `ts`, `mts`, `cts` |
| `code` | `tsx` | `tsx` |
| `code` | `fortran-fixed-form` | `f` |
| `code` | `fortran-free-form` | `f90` |
| `code` | `diff` | `diff`, `patch` |
| `log` | `log` | `log` |
| `data` | `json` | `json` |
| `data` | `jsonl` | `jsonl` |
| `data` | `xml` | `xml` |
| `data` | `text` | `h5ad`, `h5mu`, `h5seurat`, `h5`, `hdf5`, `loom`, `rds`, `rdata`, `rda`, `npy`, `npz`, `pkl`, `feather`, `arrow`, `sqlite`, `db`, `mtx`, `gmt`, `bam`, `sam`, `cram`, `bai`, `vcf`, `bcf`, `bed`, `bb`, `bigbed`, `narrowpeak`, `broadpeak`, `gff`, `gff3`, `gtf`, `fa`, `fasta`, `fna`, `faa`, `fastq`, `fq`, `bw`, `bigwig`, `bedgraph`, `fai`, `nwk`, `newick`, `sdf`, `mol2`, `tif`, `tiff`, `svs`, `nii`, `dcm`, `zip`, `tar`, `bz2`, `xz`, `zst` |
| `doc` | `markdown` | `md`, `rmd`, `qmd` |
| `doc` | `html` | `html`, `htm` |
| `doc` | `latex` | `tex`, `cls`, `sty` |
| `doc` | `bibtex` | `bib` |
| `doc` | `rst` | `rst` |
| `doc` | `text` | `txt`, `docx`, `pdf` |
| `structure` | `text` | `pdb`, `ent`, `cif`, `mmcif`, `bcif` |

The extension of a file name is the text after its last dot. A file name has no extension in each of these cases:

- It has no dot.
- Its only dot is its first character.
- It ends with a dot.

A name entry of the map MUST match the whole file name, and it wins over the extension. The match of an extension and of a name MUST have no regard to case.

For a file name that the table does not know, the server MUST use the language data of GitHub Linguist. The order of the lookup is:

1. A name entry of the table.
2. A Linguist language with a grammar whose file names hold the whole file name.
3. The extension in the table.
4. A Linguist language whose extensions hold the extension.
5. A Linguist language with no grammar whose file names hold the whole file name.

The language of a Linguist language is its language id in the highlighter, or `text` when the highlighter has no grammar for it. A Linguist language with a grammar is a language whose id is not `text`. The language id comes from the name or an alias of the Linguist language. FreeMarker and CQL have no language id, because their aliases name the grammars of Fluent and of Cypher.

When an extension has more than one Linguist language, a language with a grammar wins. Then the language whose primary extension it is wins. The primary extension is the first extension of the Linguist language. Otherwise the first language in the order of the Linguist names wins. When a file name has more than one Linguist language with a grammar, the first language in the order of the Linguist names wins.

The kind of a Linguist language comes from its type:

| Linguist type | Kind |
| --- | --- |
| `programming` | `code` |
| `markup` | `code` |
| `prose` | `doc` |
| `data` | `data` |

The language ids of the highlighter are the ids and the aliases of shiki 4.5.0, the highlighter of Flamme. A Linguist alias of an id gives the id, not the alias.

A file name that the table and the Linguist data do not know MUST give the kind `null` and the language `text`.

A file name whose extension is `gz` MUST take the kind of the extension before `.gz`, when the table knows that extension. Otherwise it MUST take the kind `data`. Its language MUST be `text`.

The kind and the language MUST come from the file name only. The folder of the file does not change them. Thus the kind can differ from the `fileType` of the artifact ledger, which comes from the folder.

#### Scenario: A table

- **WHEN** the server takes the kind of `counts.csv` and of `Counts.CSV`
- **THEN** each kind is `table`, and each language is `csv`

#### Scenario: A compressed table

- **WHEN** the server takes the kind of `counts.csv.gz`
- **THEN** the kind is `table`, and the language is `text`

#### Scenario: A compressed file of an unknown kind

- **WHEN** the server takes the kind of `reads.gz` and of `archive.tar.gz`
- **THEN** each kind is `data`

#### Scenario: An R script

- **WHEN** the server takes the kind of `analysis.R`
- **THEN** the kind is `code`, and the language is `r`

#### Scenario: A workflow file with no extension

- **WHEN** the server takes the kind of `Snakefile` and of `Dockerfile`
- **THEN** each kind is `code`, and the languages are `python` and `docker`

#### Scenario: A protein structure

- **WHEN** the server takes the kind of `1abc.cif`
- **THEN** the kind is `structure`

#### Scenario: A script of run_script

- **WHEN** the server takes the kind of `call_1.js` and of `plot.tsx`
- **THEN** each kind is `code`, and the languages are `javascript` and `tsx`

#### Scenario: A text note

- **WHEN** the server takes the kind of `README.txt`
- **THEN** the kind is `doc`, and the language is `text`

#### Scenario: A language that only Linguist knows

- **WHEN** the server takes the kind of `build.kts`, `main.swift`, and `Gemfile`
- **THEN** each kind is `code`, and the languages are `kotlin`, `swift`, and `ruby`

#### Scenario: A Linguist file name

- **WHEN** the server takes the kind of `.bashrc`
- **THEN** the kind is `code`, and the language is `shellscript`

#### Scenario: A Linguist file name wins over the extension in the table

- **WHEN** the server takes the kind of `CMakeLists.txt`
- **THEN** the kind is `code`, and the language is `cmake`

#### Scenario: A Linguist alias that names a different grammar

- **WHEN** the server takes the kind of `query.cql`
- **THEN** the kind is `code`, and the language is `text`

#### Scenario: A Linguist language with no grammar

- **WHEN** the server takes the kind of `model.stan`
- **THEN** the kind is `code`, and the language is `text`

#### Scenario: A Linguist file name with no grammar

- **WHEN** the server takes the kind of `BUILD` and of `pom.xml`
- **THEN** the kinds are `code` and `data`, and the languages are `text` and `xml`

#### Scenario: A grammar wins a tie in the Linguist data

- **WHEN** the server takes the kind of `pom.xml` and of `boot.s`
- **THEN** the languages are `xml` and `asm`

#### Scenario: The reading of an analyst

- **WHEN** the server takes the kind of `cad.mod`, `fit.pro`, `run.t`, and `paper.cls`
- **THEN** the kinds are `code`, `code`, `code`, and `doc`, and the languages are `text`, `text`, `perl`, and `latex`

#### Scenario: The table wins over Linguist

- **WHEN** the server takes the kind of `fit.m` and of `run.do`
- **THEN** the languages are `matlab` and `stata`

#### Scenario: A name with no known kind

- **WHEN** the server takes the kind of `notes.xyz`, `README`, and `draft.`
- **THEN** each kind is `null`, and each language is `text`

#### Scenario: A file of data

- **WHEN** a client lists a folder with `cells.h5mu`, `slide.svs`, `brain.nii`, `slice.dcm`, `peaks.narrowPeak`, and `genes.bb`
- **THEN** the kind of each file is `data`, and its language is `text`

### Requirement: The server gives a preview of a file or a folder

`GET /api/v1/fs/preview?path=<absolute path>` MUST give one member of the preview union for the file or the folder at the path. The path can name each file and each folder of the machine. The query value `analysisId` MUST NOT change the content of the preview. It adds only the rule for the links of an analysis.

The server MUST remove each `.` and `..` segment of the path as text. It MUST resolve each symbolic link of the path, and preview the real path. Thus a link gives the preview of its target. A symbolic link that replaces the last part of the real path after this resolve MUST NOT give a preview of its target. For a folder, the server MUST make sure after the read that the real path is still the folder that it opened. Otherwise it MUST answer 403 `forbidden`.

The kind of a file comes from the name of the real path, through the kind map of the file system routes. The members are:

- `figure`, for a regular file of the kind `figure`: `{kind, src, alt}`. `src` is the URL of the read route for the real path, `/api/v1/fs/read?path=<the encoded real path>`, relative to the origin of the server. `alt` is the name of the file. The server MUST NOT read the bytes of a figure.
- `folder`, for a folder: `{kind, items, kinds, names}`. `items` is the count of the entries that are not hidden, in one level of the folder. `kinds` gives `{kind, count}` for each kind with a count above 0: `folder` first, then the order of the kind map. An entry whose name has no kind counts in `items` only. `names` gives `{name, dir, kind}` for the first 10 entries in the order of the folder list. `dir` is true for a folder, and `kind` is `null` for a folder. The kind and `dir` come from the folder read. Thus the server takes no `stat` of an entry, and a link to a folder counts as a file.
- `table`, for a delimited file: `{kind, text, separator, columnCount, rowCount}`. A delimited file has the kind `table`, or it has the kind `doc` and the extension `txt`. Its head holds the full header record, and its header holds a tab or a comma. The header record is the text before the first line end outside double quotes. `text` is the text of the head. `separator` is a tab when the header holds one, and a comma otherwise. `columnCount` is the count of the fields of the header. A separator inside double quotes does not split a field. `rowCount` is the count of the records after the header when the head holds the full file, and `null` otherwise. A line end inside double quotes does not end a record. An empty last line does not count.
- `text`, for each other file whose head is text: `{kind, language, code}`. `code` is the text of the head. `language` comes from the map of the file system routes. It is `text` for a name that the map does not know.
- `card`, for a file whose head holds a NUL byte, or a byte sequence that is not UTF-8: `{kind, format, mediaType}`. `format` is the extension of the name in lower case, or `null` for a name with no extension. `mediaType` is the `Content-Type` that `GET /api/v1/fs/read` gives for the name. Thus a client can select a renderer, for example for a PDF file, with no map of its own.

The server MUST read at most a fixed maximum count of bytes from the start of a file, the head. When the file is longer than the head, the text of the head MUST end at its last line end. A head with no line end keeps its text, and it ends at its last whole character. A head holds the full header record when it holds the full file, or when it holds a line end outside double quotes. A head that does not hold the full header record never gives `table`.

The server MUST read one level of a folder, with no `stat` for an entry. Its memory MUST NOT grow with the count of the entries.

The server MUST run each disk operation of the route off the event loop. A file or a folder on a hung mount MUST stop only its own request. The route MUST lift the idle timeout of its connection.

#### Scenario: A table

- **GIVEN** the file `counts.csv` with the text `gene,"a,b",c\nTP53,1,2\nEGFR,3,4\n`
- **WHEN** a client asks for the preview of the file
- **THEN** the server answers 200 with `kind` `table`, the full text, the separator `,`, `columnCount` 3, and `rowCount` 2

#### Scenario: A table longer than the head

- **GIVEN** a TSV file that is longer than the head
- **WHEN** a client asks for its preview
- **THEN** the member is `table` with the separator tab, the text ends with a line end, and `rowCount` is `null`

#### Scenario: A text file

- **GIVEN** the file `analysis.py`
- **WHEN** a client asks for its preview
- **THEN** the member is `text` with the language `python` and the text of the file

#### Scenario: A table file with no separator

- **GIVEN** the file `counts.tsv` whose first line holds no tab and no comma
- **WHEN** a client asks for its preview
- **THEN** the member is `text` with the language `tsv`

#### Scenario: A text note

- **GIVEN** the file `notes.txt` whose first line holds no tab and no comma
- **WHEN** a client asks for its preview
- **THEN** the member is `text` with the language `text`

#### Scenario: A code file with the extension txt

- **GIVEN** the file `CMakeLists.txt` whose first line holds a comma
- **WHEN** a client asks for its preview
- **THEN** the member is `text` with the language `cmake`

#### Scenario: A delimited text file

- **GIVEN** the file `GSE78220_counts.txt` with the text `gene\tS1\tS2\nTP53\t1\t2\n`
- **WHEN** a client asks for its preview
- **THEN** the member is `table` with the separator tab, `columnCount` 3, and `rowCount` 1

#### Scenario: A binary file

- **GIVEN** the file `matrix.h5ad`, whose head holds a NUL byte
- **WHEN** a client asks for its preview
- **THEN** the member is `card` with the format `h5ad` and the media type `application/octet-stream`

#### Scenario: A figure

- **GIVEN** the file `<P>/volcano.png`
- **WHEN** a client asks for its preview
- **THEN** the member is `figure` with `src` `/api/v1/fs/read?path=<the encoded path of the file>` and `alt` `volcano.png`

#### Scenario: A folder

- **GIVEN** a folder that holds the folder `raw`, the files `a.csv`, `b.csv`, `plot.png`, and `README`, and the file `.cache`
- **WHEN** a client asks for its preview
- **THEN** the member is `folder` with `items` 5
- **AND** `kinds` is `[{kind: "folder", count: 1}, {kind: "table", count: 2}, {kind: "figure", count: 1}]`
- **AND** `names` starts with `raw`, with `dir` true

#### Scenario: A link to a file

- **GIVEN** a symbolic link `latest.csv` to the file `run7.csv`
- **WHEN** a client asks for the preview of the link
- **THEN** the member is the preview of `run7.csv`

#### Scenario: A folder that is not the opened folder after the read

- **GIVEN** a folder whose real path names a different folder after the server opened it
- **WHEN** the server ends the read of the folder
- **THEN** the server answers 403 `forbidden`

#### Scenario: A link that replaces the file after the resolve

- **GIVEN** a file whose last part becomes a symbolic link after the server resolved the path
- **WHEN** the server opens the real path
- **THEN** the server answers 403 `forbidden`, and the response holds no byte of the target

#### Scenario: A PDF file

- **GIVEN** the file `paper.pdf`, whose head holds a byte sequence that is not UTF-8
- **WHEN** a client asks for its preview
- **THEN** the member is `card` with the format `pdf` and the media type `application/pdf`

### Requirement: A preview, a read, and a list of an analysis keep the links of an agent inside the project

An agent can write into the workspace of its analysis and into the download folder of the project. `GET /api/v1/fs/preview`, `GET /api/v1/fs/read`, and `GET /api/v1/fs/list` with an `analysisId` MUST follow the path link by link. A link that one of these folders holds MUST end in the workspace, in the download folder, or in the Local files of the project. A place that `isSource` does not mark is not in the Local files. Otherwise the server MUST answer 403 `forbidden` with `details.code` `outside_project`, and the response holds no byte and no entry of the target. The message MUST give the reason, and it MUST say that the person can open the folder of the target directly.

The folder that holds the link decides, not the start of the path. Thus a link of the person into the workspace does not open a link of the workspace that leads outside. The download folder counts as a folder of the agent, also when it is inside a folder of the Local files.

When the disk does not show one of these folders now, the rule MUST apply to each link, because the link can be in that folder.

A link in each other folder is the work of the person, and it MUST open as before. A path with no link MUST open as before. The server looks for the target before it applies the rule, thus a link to an absent path MUST answer 404 `not_found`, also when that path is outside the project. A request with no `analysisId` MUST NOT get this rule, thus the file picker can open each place on the machine. The list of the folder that holds a link MUST show the link and its facts as before. `itemCount` of a link to a folder is the count of the target, as `size` and the other facts are of the target.

The server MUST open the path that it checked. A link that comes into this path after the check MUST NOT give a byte of its target. For a list, the server MUST make sure before and after the read that the path is still the folder that it opened. Otherwise it MUST answer 403 `forbidden`.

#### Scenario: A link of the workspace that leads outside

- **GIVEN** a link in the workspace of analysis `a1` to a file outside the project
- **WHEN** a client asks for the preview or the bytes of the link with `analysisId=a1`
- **THEN** the server answers 403 `forbidden` with `details.code` `outside_project`

#### Scenario: A link of the download folder

- **GIVEN** a link in the download folder of the project to a file outside the project
- **WHEN** a client asks for the preview or the bytes of the link with the `analysisId`
- **THEN** the server answers 403 `forbidden` with `details.code` `outside_project`

#### Scenario: A link inside the project

- **GIVEN** a link in the workspace to a file of the Local files of the project
- **WHEN** a client asks for the preview or the bytes of the link with the `analysisId`
- **THEN** the server gives the file

#### Scenario: A link of the person

- **GIVEN** a link to a file outside the project, in a folder of the Local files that is not the download folder
- **WHEN** a client asks for the preview or the bytes of the link with the `analysisId`
- **THEN** the server gives the file

#### Scenario: A link that comes after the check

- **GIVEN** a file of the workspace that becomes a link to outside after the server checked the path
- **WHEN** the server opens the path
- **THEN** the open fails, and the response holds no byte of the target

#### Scenario: The folder of the analysis is not on the disk

- **GIVEN** an analysis whose folder the disk does not show now
- **WHEN** a client asks for the bytes of a link that leads outside the project, with the `analysisId`
- **THEN** the server answers 403 `forbidden` with `details.code` `outside_project`

#### Scenario: A link with no analysis

- **WHEN** a client asks for the preview or the bytes of a link with no `analysisId`
- **THEN** the server gives the target of the link

#### Scenario: A list through a link of an agent

- **GIVEN** a link in the workspace, or in the download folder, to a folder outside the project
- **WHEN** a client lists the link, or a folder below it, with the `analysisId`
- **THEN** the server answers 403 `forbidden` with `details.code` `outside_project`, and the message says that the person can open the folder of the target directly

#### Scenario: A list through a link of the person

- **GIVEN** a link to a folder on a different disk, in a folder of the Local files that is not the download folder
- **WHEN** a client lists the link, or a folder below it, with the `analysisId`
- **THEN** the server gives the entries of the folder

#### Scenario: A link that comes during a list

- **GIVEN** a folder of the workspace that becomes a link to outside after the server checked the path
- **WHEN** the server ends the list in the folder
- **THEN** the server answers 403 `forbidden`, and the response holds no entry of the target

#### Scenario: A link of the workspace to a hidden folder of a source

- **GIVEN** a link in the workspace to a file in the folder `.inflexa` of a folder item, outside the workspace
- **WHEN** a client reads the link with `analysisId`
- **THEN** the server answers 403 `forbidden` with `details.code` `outside_project`

### Requirement: The preview route refuses a bad request with a named error

The preview route MUST give these errors:

- 400 `validation_error` when `path` is absent or empty, is not absolute, or holds a NUL byte
- 404 `not_found` when the path does not exist. A symbolic link to a path that does not exist also gets 404. A loop of symbolic links, and a path with a part that is not a folder, also get 404.
- 400 `validation_error` when the path names an entry that is not a regular file and not a folder. A platform can fail the real path of a socket. Then the socket gets 403 by the last rule.
- 403 `forbidden` when a symbolic link replaces the last part of the real path after the server resolved it
- 403 `forbidden` for each other failure of the resolve, of the open, of the facts, or of the read. The message names the cause, and `details.code` holds the error code of the operating system.

The errors of the query value `analysisId` come from the guard of the file system routes.

#### Scenario: A relative path

- **WHEN** a client sends `GET /api/v1/fs/preview?path=data/counts.csv`
- **THEN** the server answers 400 `validation_error`

#### Scenario: A path that does not exist

- **WHEN** a client asks for the preview of an absolute path that does not exist
- **THEN** the server answers 404 `not_found`

#### Scenario: An unreadable file

- **GIVEN** a file whose mode is 000, and a server that does not run as root
- **WHEN** a client asks for its preview
- **THEN** the server answers 403 `forbidden`, and `details.code` is `EACCES`

### Requirement: The server searches the names under a folder

`GET /api/v1/fs/search?path=<absolute path>&q=<text>` MUST give the entries under the folder whose name matches `q`. The body is `{hits, truncated}`. Each hit is `{entry, subpath}`:

- `entry`: the entry in the shape of a list entry of `GET /api/v1/fs/list`, with each field of that shape and the same enrichment: `kind`, `itemCount`, `isSource`, and `origin`.
- `subpath`: the path of the folder that holds the entry, relative to the canonical scope, with `/` as the separator. It is the empty string for a direct child of the scope.

The match MUST use the subsequence contract of the fuzzy scorer against the name of the entry. A folder and a file are both entries. An empty or absent `q` MUST match each entry. The hits MUST be in the order of the score, best first. Two hits with one score MUST be in the order of their depth, the shallower first, and then in code-unit order of their name.

The query value `limit` MUST bound the count of the hits, with the default 50 and the maximum 200. A value that is not a positive integer gives the default. The server MUST keep only the best `limit` hits during the score. It MUST NOT sort each match.

The query value `hidden` MUST take the values of `fs/list`. Without `hidden=true`, the walk MUST skip each hidden entry and MUST NOT enter a hidden folder. With `hidden=true`, the walk MUST index each hidden entry and enter each hidden folder.

A Zarr store below the scope MUST be one entry, as in the list: its name can match, and the walk MUST NOT index an entry inside it, also with `hidden=true`. A folder is a Zarr store when it holds a file, and not a folder or a link, with the name `zarr.json`, `.zgroup`, or `.zarray`. When the scope itself is a store, or a group of one, the walk MUST index each entry below it.

The server MUST read the facts, the item count, the source mark, and the origin only for the hits of the response. It MUST send at most one read of the artifact ledger for each response, with the rules of the list.

`truncated` MUST be true when the walk of the scope is not complete at the time of the score. It MUST also be true when a cap stopped the walk. It MUST be false when the walk ended with no cap. A folder that the walk skipped, because the server cannot read it, MUST NOT set `truncated`.

#### Scenario: A nested hit

- **GIVEN** the scope `/data` that holds `raw/counts.csv` and `figures/volcano.png`
- **WHEN** a client sends `GET /api/v1/fs/search?path=/data&q=volc`
- **THEN** the server answers 200 with one hit, whose `entry.name` is `volcano.png`, whose `entry.path` is `/data/figures/volcano.png`, and whose `subpath` is `figures`
- **AND** `entry.kind` is `figure`

#### Scenario: A folder is a hit

- **GIVEN** the scope `/data` that holds the folder `figures`
- **WHEN** a client searches `/data` for `fig`
- **THEN** one hit has `entry.name` `figures`, `entry.type` `folder`, and `subpath` the empty string

#### Scenario: A hidden entry stays out of the hits

- **GIVEN** the scope `/data` that holds `.cache/volcano.png` and `figures/volcano.png`
- **WHEN** a client searches `/data` for `volcano` with no `hidden`
- **THEN** the hits hold `figures/volcano.png` only
- **AND** a search with `hidden=true` gives the two entries

#### Scenario: The best hits only

- **GIVEN** a scope with 30 entries whose name matches `a`
- **WHEN** a client searches for `a` with `limit=10`
- **THEN** the response holds 10 hits, in the order of the score

#### Scenario: One ledger read for the hits

- **GIVEN** analysis `a1` whose workspace folder is the scope, and a runtime that is ready
- **WHEN** a client searches the scope with `analysisId=a1` and gets 5 hits
- **THEN** the server sends one read of the artifact ledger, for the paths of the 5 hits
- **AND** each hit inside the workspace folder carries the `origin` of its ledger row

#### Scenario: The facts come for the hits only

- **GIVEN** a scope with 1000 entries, of which 3 match the query
- **WHEN** a client searches the scope
- **THEN** the server reads the facts of the 3 hits, and of no other entry

#### Scenario: A Zarr store in the scope

- **GIVEN** the store `/data/cells.zarr` with the array `obs/n_counts`
- **WHEN** a client sends `GET /api/v1/fs/search?path=/data&q=counts`, and then the same with `q=cells`
- **THEN** the first response has no hit inside the store, and the second one has the hit `cells.zarr`

### Requirement: A search walks a scope one time and keeps a name index

The server MUST keep one name index for each canonical scope and `hidden` value. The first search of a scope MUST start the walk of the scope. A later search of the same scope MUST score the index in memory, while the walk runs or after it. It MUST NOT start a second walk. Two concurrent searches of one scope MUST share one walk.

A search during the walk MUST score the entries that the walk reached so far, with `truncated` true. A search MUST wait for the read of the scope itself. Then it MUST wait for the walk only until a short bound (500 ms) after the start of the walk. Thus a search of a small scope answers complete in one request, and a later keystroke during the walk answers at once.

The walk MUST read each folder with one read of its names and types. It MUST take no `stat` of an entry. It MUST NOT enter a symbolic link. It MUST skip a folder that it cannot read, and the search MUST still answer. The walk MUST read folders in a queue of fixed width. The walk MUST run in a child process of the server.

The index MUST keep the name and the parent of each entry. It MUST NOT keep a full path string for each entry. The server MUST build the full path of a hit only for the hits of a response.

A client disconnect MUST NOT stop the walk. The walk belongs to the index, and the next keystroke of the same picker reads the same index. The walk stops only at a cap, at the end of the scope, or when the server evicts the index.

#### Scenario: A second search scores the index

- **GIVEN** a scope whose walk is complete
- **WHEN** a client searches the scope a second time with a different `q`
- **THEN** the server reads no folder of the scope, and it answers from the index

#### Scenario: Concurrent searches share one walk

- **WHEN** two clients search one scope at the same time
- **THEN** the server starts one walk child for the scope

#### Scenario: An unreadable folder is skipped

- **GIVEN** a scope that holds the folder `locked` with mode 000 and the file `open.csv`
- **WHEN** a client searches the scope for `open`
- **THEN** the server answers 200 with `open.csv`, and `locked` is an entry of the index
- **AND** `truncated` is false after the walk ends

#### Scenario: A symbolic link is not entered

- **GIVEN** a scope that holds a link `ext` to a folder that holds `deep.csv`
- **WHEN** a client searches the scope for `deep`
- **THEN** the hits are empty, and a search for `ext` gives the link entry

#### Scenario: A disconnect keeps the walk

- **GIVEN** a search whose walk runs
- **WHEN** the client closes the connection before the response
- **THEN** the walk continues, and the next search of the scope finds the index more complete

### Requirement: The walk of a search runs in a child process

The server MUST run the walk of a search in a child process. The server MUST start the child as the CLI binary itself, with the hidden command `inflexa server walk <scope>`. The start uses the self-invocation of the detached server and the transfers. A read that hangs in the kernel then holds a thread of the child, and never a thread of the server. Each other request of the server MUST answer while a walk child hangs.

The child MUST walk with the rules of the walk. These are one read of the names and the types of each folder, no `stat`, and no entry into a symbolic link. The hidden filter, the depth cap, and the skip of an unreadable folder also apply. It MUST write one compact binary record for each entry to its stdout, in large buffers. A record holds the parent index, the type, and the name bytes. A failed read of the scope itself MUST be a record that carries the error code, thus the search keeps its 404, 400, and 403 answers. The child MUST write a record when the read of the scope lands, and a record at the end of the walk. A stream that ends without the end record MUST leave the index truncated.

The server MUST build the name index from the stream, with no full path and no string for each entry. The server MUST own each cap. The caps are the count of entries of one index, the total across the indexes, the time budget, the TTL, and the eviction. When a cap cuts a walk, or when the server evicts its index, the server MUST kill the child with `SIGKILL` at once. The same applies when the cache stops. It MUST NOT wait for the exit of the child. A child that does not die MUST hold no resource of the server.

The child MUST exit when the server is gone: a write to the closed pipe, or a check of the parent process, ends it.

The server MUST bound the count of walk children that it reads. A child frees its slot at the end of its stream or at its kill. A walk beyond the bound MUST wait in a queue for a free slot, in the order of the searches. A search on a walk in the queue MUST wait for the start of its child at most the short bound (500 ms). When the child starts in that time, the search MUST wait for the read of the scope, as each search does. When it does not, the search MUST answer with no hit and `truncated` true, and a later search gives the scope error.

A failed start of the child MUST give 500 `internal_error` to the search.

#### Scenario: A hung read stalls no other request

- **GIVEN** a walk child whose reads never return
- **WHEN** a client sends `GET /api/v1/fs/list` for a different folder
- **THEN** the server answers the list

#### Scenario: The time budget kills the child

- **GIVEN** a walk child that writes nothing
- **WHEN** the time budget of the walk passes
- **THEN** the server sends `SIGKILL` to the child, and the next search answers with `truncated` true

#### Scenario: The entry cap kills the child

- **GIVEN** a server whose entry cap for one index is 10, and a child that streams 100 records
- **WHEN** a client searches the scope
- **THEN** the server sends `SIGKILL` to the child, the index holds at most 10 entries, and `truncated` is true

#### Scenario: An eviction kills the child

- **GIVEN** a walk child that still runs
- **WHEN** the server evicts its index
- **THEN** the server sends `SIGKILL` to the child

#### Scenario: A failed scope read keeps its answer

- **GIVEN** a scope that does not exist
- **WHEN** a client searches it
- **THEN** the child writes the error record, and the server answers 404 `not_found`

#### Scenario: The records build the same index

- **GIVEN** a temp tree with folders, files, a symbolic link, and a hidden entry
- **WHEN** the child walks it and the server reads the records
- **THEN** the index holds the same entries, parents, types, and names as a walk of the tree in the server process

#### Scenario: A walk waits for a slot

- **GIVEN** a server whose bound on walk children is 1, and a walk child that runs
- **WHEN** a client searches a second scope
- **THEN** the second child starts after the first child ends, and the second search answers with `truncated` true after the short bound

#### Scenario: A stream that ends early leaves the index truncated

- **GIVEN** a walk child that exits after some records and before the end record
- **WHEN** a client searches the scope after the exit
- **THEN** the hits come from the records that landed, and `truncated` is true

### Requirement: A search is bounded in time and memory

The server MUST stop a walk at each of these caps, and the response MUST then carry `truncated` true:

- a depth below the scope
- a count of entries for one index
- a count of entries across all indexes
- a time budget for the walk

The server MUST also bound the count of indexes. The server MUST evict an index that no search used for a TTL, with or without a later search. When a new index would exceed the count across all indexes, the server MUST evict the least recently used index first. An eviction MUST stop the walk of the evicted index.

#### Scenario: The entry cap truncates

- **GIVEN** a server whose entry cap for one index is 10, and a scope with 25 entries
- **WHEN** a client searches the scope
- **THEN** the response has `truncated` true, and the index holds at most 10 entries

#### Scenario: The depth cap truncates

- **GIVEN** a server whose depth cap is 2, and a scope with the file `a/b/c/deep.csv`
- **WHEN** a client searches the scope for `deep`
- **THEN** the hits are empty, and `truncated` is true

#### Scenario: An idle index is evicted

- **GIVEN** a server whose TTL is 1 s, and a scope that a client searched
- **WHEN** 2 s pass and the client searches the scope again
- **THEN** the server walks the scope again

#### Scenario: The total cap evicts the oldest index

- **GIVEN** a server whose total cap holds two indexes and not three
- **WHEN** a client searches three scopes in order
- **THEN** the index of the first scope is evicted, and the two later indexes stay

#### Scenario: A later keystroke does not wait

- **GIVEN** a scope whose walk started more than 500 ms ago and still runs
- **WHEN** a client searches the scope
- **THEN** the server answers at once with the entries so far, and `truncated` is true

### Requirement: The search refuses a bad request with a named error

The search route MUST take the `path` rules of the list: 400 `validation_error` for an absent, relative, or NUL path, and for a `hidden` value that is not `true` or `false`. It MUST answer 404 `not_found` when the scope does not exist, and 400 `validation_error` when the scope names a file. It MUST answer 403 `forbidden` with `details.code` when the server cannot read the scope. The route MUST take the analysis guard of the file system routes.

#### Scenario: A relative scope

- **WHEN** a client sends `GET /api/v1/fs/search?path=data&q=a`
- **THEN** the server answers 400 `validation_error`

#### Scenario: An absent scope

- **WHEN** a client searches an absolute path that does not exist
- **THEN** the server answers 404 `not_found`

#### Scenario: An unreadable scope

- **GIVEN** a folder whose mode is 000, and a server that does not run as root
- **WHEN** a client searches the folder
- **THEN** the server answers 403 `forbidden`, and `details.code` is `EACCES`

#### Scenario: An unknown analysis

- **WHEN** a client sends `GET /api/v1/fs/search?path=/&q=a&analysisId=nope`, and no analysis has the id `nope`
- **THEN** the server answers 404 `not_found`, and it reads no folder

### Requirement: The analysis list gives a summary of each analysis

Each item of `GET /api/v1/analyses` MUST carry the analysis view, `anchorPath`, and `usage` when the usage read succeeds. Each item MUST also carry these fields:

- `lastActivityAt`: the stored activity time of the analysis, as an ISO 8601 string.
- `folderPresent`: `true` when the cached anchor path exists on disk at the request. It is `false` when the path is `null` or does not exist.
- `latestRun`: `{ runId, status, planTitle, doneSteps, totalSteps, startedAt, completedAt }` from the grouped newest-run read of the harness, or `null`. `planTitle` is `null` when the run has no title.
- `pendingAsks`: the count of the pending asks of the analysis, or `null`.
- `busy`: the busy reasons that `GET {A}` gives for the same state of the server.

The `sort` query value MUST select the order. `activity` orders by the activity time, newest first. `created` orders by the creation time, newest first, and it is the default. An absent or empty `sort` selects the default. Each order MUST break a tie with the id, so that two pages never overlap. A different value MUST give 400 `validation_error` with the field error under `sort`. The `project` filter MUST apply to each order.

The count of the database reads of one request MUST NOT depend on the page size. The SQLite reads are the page, the total, and the grouped usage, plus the project resolve when `project` is set. When the phase is `ready`, the Postgres reads are these:

- one grouped newest-run read
- one grouped read of the live durable work, with the liveness rule of the busy gate
- one `askGateway.pending()` call

The existence checks of the anchor paths MUST run with a bounded width.

The route reads only SQLite and the disk before the phase is `ready`, thus it MUST answer in each phase. Until the phase is `ready`, `latestRun` and `pendingAsks` MUST be `null`. Then `busy` MUST hold only the reason that the server knows with no runtime: the chat turn. The SQLite fields MUST stay.

A Postgres read that fails MUST NOT fail the list. This includes the `askGateway.pending()` call. The field of that read MUST be `null` on each item, and the failure MUST go to the log. A failed live-work read MUST add `run_state_unreadable` to the busy reasons of each item. The rule of the busy gate is the same: an unreadable state reads as busy.

#### Scenario: A page sorted by activity

- **GIVEN** 30 analyses, each with runs, in a server whose phase is `ready`
- **WHEN** a client sends `GET /api/v1/analyses?sort=activity&perPage=20`
- **THEN** the server gives the 20 analyses with the newest activity, newest first, each with its summary
- **AND** it sends the same count of Postgres reads as for `perPage=1`

#### Scenario: The list during the boot

- **GIVEN** a server whose phase is `starting`
- **WHEN** a client sends `GET /api/v1/analyses`
- **THEN** the server answers 200
- **AND** each item has `lastActivityAt` and `folderPresent`, and `latestRun` and `pendingAsks` are `null`

#### Scenario: A bad sort value

- **WHEN** a client sends `GET /api/v1/analyses?sort=name`
- **THEN** the server answers 400 `validation_error` with a field error under `sort`

#### Scenario: A run with a live workflow

- **GIVEN** an analysis whose newest run is `running` with a live workflow
- **WHEN** a client lists the analyses
- **THEN** its item has `latestRun.status` `running`, and `busy` holds `run`

#### Scenario: A folder that is gone

- **GIVEN** an analysis whose cached anchor path no longer exists
- **WHEN** a client lists the analyses
- **THEN** its item has `folderPresent` `false`

#### Scenario: A failed run read does not fail the list

- **GIVEN** a server whose grouped newest-run read fails
- **WHEN** a client lists the analyses
- **THEN** the server answers 200, and each item has `latestRun` `null`

#### Scenario: A failed ask read does not fail the list

- **GIVEN** a server whose `askGateway.pending()` call rejects
- **WHEN** a client lists the analyses
- **THEN** the server answers 200, and each item has `pendingAsks` `null`

### Requirement: The attention read gives the work that waits for the person

`GET /api/v1/attention` MUST give five lists over each analysis: `asks`, `activeRuns`, `unseenRuns`, `recentThreads`, and `waitingPlans`. The route reads Postgres, thus it MUST answer 503 `unavailable` until the phase is `ready`.

The lists MUST hold these items:

- `asks`: each pending ask of the ledger, the oldest first. An item carries `askId`, `analysisId`, `analysisName`, `threadId`, `title`, `command`, `createdAt`, and `stale`. `stale` is `true` when no turn runs on the thread of the ask, by the rule of the running turn of a thread. An ask with no thread is the ask of a sandbox step, and it is stale when no run of its analysis runs.
- `activeRuns`: each run with a live workflow, by the liveness rule of the busy gate, the newest start first. An item carries `runId`, `analysisId`, `analysisName`, `threadId`, `planTitle`, `doneSteps`, `totalSteps`, and `startedAt`, and `ask` when the run agent of the run has an open ask. `planTitle` and `threadId` are `null` when the run has none. One read MUST give the asks of all the runs of the list. A run whose progress read gives a terminal status ended between the two reads, and the list MUST leave it out.
- `unseenRuns`: each run that has no seen mark, among the newest 200 terminal runs that ended at or after the seen baseline, the newest end first. An unseen run that is older than these 200 runs is absent. An item carries `runId`, `analysisId`, `analysisName`, `status`, and `completedAt`.
- `recentThreads`: the newest live conversation threads, the newest update first. An item carries the fields of a thread on the wire and `analysisName`.
- `waitingPlans`: each plan of the local user that waits for an approval under the silent-chat rule of `plan-reads` (hiding plans whose chat had no message for 14 days), the newest first, at most 200 items. An item carries `planId`, `analysisId`, `analysisName`, `threadId`, `createdAt`, and `title`. `title` is `null` when the plan has none.

`activeRuns`, `unseenRuns`, and `waitingPlans` MUST each hold at most 200 items. The `limit` query value sets the count of `recentThreads`. A value that is not a positive integer selects 10. A value above 200 selects 200.

Each item MUST name an analysis that has a SQLite row, and `analysisName` is the name of that row. The read MUST leave out an item whose analysis has no row, because no `{A}` route can open it. When the seen baseline is absent, `unseenRuns` MUST be empty.

The count of the reads of one request MUST NOT depend on the count of analyses or of items. The Postgres reads are these:

- one `askGateway.pending()` call
- one read of the live runs
- one progress read of those runs, and none when no run is live
- one read of the newest 200 runs that ended at or after the seen baseline, and none when the seen baseline is absent. The read gets no list of seen marks.
- one read of the newest threads
- one read of the waiting plans of the local user across all local analysis ids, and none when no analysis exists
- one read of the live turns of the threads of the asks and of the newest threads

The SQLite reads are the read of the seen baseline, the read of all local analysis ids, the read of the seen marks of the ended runs of that read, and the read of the names of the analyses. Each sends a fixed count of statements. The count of the seen marks MUST NOT change the size of a read. A failed read MUST give 500 `internal_error`, and the failure MUST go to the log.

#### Scenario: An ask and a run of two analyses

- **GIVEN** an open ask in analysis `a1` and a run with a live workflow in analysis `a2`
- **WHEN** a client sends `GET /api/v1/attention`
- **THEN** `asks` holds the ask with the name of `a1`, and `activeRuns` holds the run with the name of `a2`

#### Scenario: A waiting plan carries its analysis name

- **GIVEN** a waiting plan in analysis `a1` of the local user and a waiting plan whose analysis has no SQLite row
- **WHEN** a client sends `GET /api/v1/attention`
- **THEN** `waitingPlans` holds the plan of `a1` with the name of `a1`, and leaves out the plan with no SQLite row

#### Scenario: An ask with no turn is stale

- **GIVEN** an open ask whose thread has no running turn, for example after the server started again
- **WHEN** a client reads the attention lists
- **THEN** the item of the ask has `stale` `true`

#### Scenario: An ask on a thread whose turn a recovery runs

- **GIVEN** an open ask whose thread is held by a turn that a recovery runs after a restart of the server
- **WHEN** a client reads the attention lists
- **THEN** the item of the ask has `stale` `false`

#### Scenario: An ask with no thread is stale

- **GIVEN** an open ask whose `threadId` is `null`, and no run of its analysis runs
- **WHEN** a client reads the attention lists
- **THEN** the item of the ask has `stale` `true`

#### Scenario: A run that ended between the reads

- **GIVEN** a run that the live-run read gives, and whose progress read gives the status `completed`
- **WHEN** a client reads the attention lists
- **THEN** `activeRuns` does not hold the run

#### Scenario: A run that ended before the change counts as seen

- **GIVEN** a terminal run whose `completed_at` is before the seen baseline
- **WHEN** a client reads the attention lists
- **THEN** `unseenRuns` does not hold the run

#### Scenario: The seen marks do not change the size of a read

- **GIVEN** seen marks of runs that are not among the newest 200 ended runs, and a seen mark of run `r1` among them
- **WHEN** a client reads the attention lists
- **THEN** the ended-run read gets no run ids, the read of the seen marks gets only the ids of the newest 200 ended runs, and `unseenRuns` does not hold `r1`

#### Scenario: The count of the reads is fixed

- **WHEN** a client reads the attention lists over 1 analysis and then over 20 analyses
- **THEN** the server sends the same count of reads for the two requests

#### Scenario: The read during the boot

- **GIVEN** a server whose phase is `starting`
- **WHEN** a client sends `GET /api/v1/attention`
- **THEN** the server answers 503 `unavailable`

#### Scenario: An analysis with no row

- **GIVEN** a pending ask of an analysis id that has no SQLite row
- **WHEN** a client reads the attention lists
- **THEN** `asks` does not hold the ask

#### Scenario: The default count of the threads

- **GIVEN** 12 live conversation threads over three analyses
- **WHEN** a client sends `GET /api/v1/attention` with no `limit`
- **THEN** `recentThreads` holds the 10 newest

#### Scenario: The ask of a step whose run runs

- **GIVEN** an open ask whose `threadId` is `null`, and a run of its analysis that runs
- **WHEN** a client reads the attention lists
- **THEN** the item of the ask has `stale` `false`

### Requirement: A person marks a terminal run as seen

`POST {A}/run/:runId/seen` MUST record a seen mark of the run in SQLite, and answer 200 with `{ seen: true }`. A second mark of the same run MUST keep the first mark and answer 200. An unknown run, or a run of a different analysis, MUST give 404 `not_found`. A run whose status is not terminal MUST give 409 `conflict`, and the route MUST record nothing. The route reads the run ledger, thus it MUST answer 503 `unavailable` until the phase is `ready`.

The mark is a fact of this machine, thus SQLite keeps it. SQLite also keeps the seen baseline: the time of the migration that adds the marks. A terminal run that ended before the baseline counts as seen with no mark. A mark is not an activity, thus it MUST NOT raise the activity time of the analysis. A delete of an analysis MUST remove its marks.

#### Scenario: A seen run leaves the list

- **GIVEN** a terminal run `r1` of analysis `a1` in `unseenRuns`
- **WHEN** a client sends `POST /api/v1/analyses/a1/run/r1/seen`
- **THEN** the server answers 200, and `unseenRuns` no longer holds `r1`

#### Scenario: A run that runs cannot be seen

- **GIVEN** run `r1` of analysis `a1` with the status `running`
- **WHEN** a client sends `POST /api/v1/analyses/a1/run/r1/seen`
- **THEN** the server answers 409 `conflict`, and SQLite holds no mark of `r1`

#### Scenario: A run of a different analysis

- **GIVEN** run `r1` of analysis `a2`
- **WHEN** a client sends `POST /api/v1/analyses/a1/run/r1/seen`
- **THEN** the server answers 404 `not_found`

### Requirement: A thread on the wire carries its running turn and its open asks

Each thread that a route gives MUST carry `runningTurnId` and `pendingAsks`. The routes are `GET {A}/conversation`, `GET {A}/threads`, `GET {T}`, and the items of `recentThreads` of the attention read.

- `runningTurnId` is the id of the newest running turn of the thread in the turn registry. Else it is the turn that holds the thread while its durable workflow is live, or `null`. The newest turn has the latest start, and the greater turn id breaks a tie.
- `pendingAsks` is the count of the pending asks of the ledger whose thread is that thread.

A route MUST read the pending asks one time and the live turns one time for each request, whatever the count of its threads. A failed ask read or turn read MUST give 500 `internal_error`. A route that writes MUST read the asks and the live turns before its write, thus a failed read changes nothing.

#### Scenario: A thread with a turn and an ask

- **GIVEN** a thread with a running turn that waits on one open ask
- **WHEN** a client lists the threads of its analysis
- **THEN** the item of the thread has the id of the turn as `runningTurnId` and `pendingAsks` 1

#### Scenario: A thread whose turn a recovery runs

- **GIVEN** a thread that a turn holds, and the turn registry does not hold the turn, because a recovery runs it after a restart of the server
- **WHEN** a client reads the thread
- **THEN** it has the id of that turn as `runningTurnId`

#### Scenario: An idle thread

- **GIVEN** a thread with no running turn and no open ask
- **WHEN** a client reads the thread
- **THEN** it has `runningTurnId` `null` and `pendingAsks` 0

#### Scenario: A failed ask read does not rename

- **GIVEN** a server whose `askGateway.pending()` call rejects
- **WHEN** a client sends `PATCH {T}` with a new title
- **THEN** the server answers 500, and the title of the thread does not change

### Requirement: The server lists the artifact ledger of an analysis

`GET {A}/artifacts` MUST give one page of the artifact ledger of the analysis in the list shape, with the key `artifacts`. Each item MUST carry these fields:

- `path`, relative to the workspace folder of the analysis. The query value `path` takes the same form.
- `absolutePath`: the canonical path of the workspace folder joined with `path`. `GET /api/v1/fs/read?path=` takes this form. It is `null` when the server cannot locate the workspace folder. When the located folder does not exist on disk, the server joins the path of the folder as it located it.
- `dataset`: the same value as the `dataset` of an entry of the folder list, or `null` for a file.
- `size`, in bytes, or `null` for a synthesis whose size nobody recorded
- `fileType`, or `null`
- `kind` and `language`: the kind and the highlighter language of the file name of `path`, from the map of the file system routes. `kind` is `null` and `language` is `text` for a name that the map does not know.
- `role`, `step_output`, `step_summary`, or `synthesis`: the kind of file. The synthesis of a run has the owner `run` and no step.
- `ownerKind`, `run`, `thread`, or `analysis`: the owner of the file, as the artifact list of Nexus gives it. A file that a session wrote outside a run has the owner `thread` or `analysis`.
- `runId` and `stepId`, or `null`
- `threadId`: the thread of a `thread` owner, else `null`
- `createdAt`, the time of the first registration of the path
- `note`: what an agent wrote about that one file, whole: the title of the note when it has one, else its description, or `null` when no agent wrote about the file. The words about a group of files are not the note of one of its files.
- `template`: the template that rendered the file, or `null`. It holds the template reference, the label, the method, the snapshot digest when the template source has releases, and the environment match. Only a script that `run_template` wrote has one. A template can come from any template source.
- `linkTarget`: the path of the target, in the form of `path`, for a result of a step that is a link to a file of the same step, else `null`. The results of a step on the local disk hold no link, thus the value is `null` for each of them.

The server MUST read the notes of one page together, and not one by one. When this read fails, the server MUST answer 500 `internal_error`.

The server MUST locate the workspace folder one time for each request, not one time for each item. The search MUST NOT make a folder, and it MUST NOT record an anchor sighting. It can repair the stored path of a moved anchor, as each workspace lookup does. A workspace folder that the server cannot locate MUST NOT fail the request. A failed read of the database MUST give 500 `internal_error`.

The query values `runId`, `stepId`, and `fileType` MUST each select the rows with that exact value. The query value `path` MUST select the row whose path is equal to the value, and case is significant. The query value `q` MUST select the rows whose path holds the text, with no regard to case. An absent or empty value MUST select each row. The filters MUST combine with AND, and `total` MUST count the rows that they select.

The extension of a path is the text after the last dot of its file name, in lower case. A file name has no extension in each of these cases:

- It has no dot.
- Its only dot is its first character.
- It ends with a dot.

The query value `extension` MUST be a list of extensions with a comma between them, for example `png,svg`. It MUST select the rows whose path has one of these extensions, with no regard to case. The server MUST remove the spaces at the start and the end of each member, and it MUST ignore an empty member. A value with no member MUST select each row.

The response MUST add `extensionCounts` to the list shape. It MUST give one entry `{ extension, count }` for each extension that a selected row has, in the order of the extension. It MUST give one last entry with `extension` `null` for the selected rows that have no extension. It MUST give no entry with a count of 0. The counts MUST sum to `total`, and they MUST NOT depend on the page.

The response MUST also add `results` to the list shape: the count of the selected rows that are a result, with no regard to the page. Each row MUST carry `isResult`. The harness decides it, and the server MUST have no rule of its own.

The query value `role` MUST select the rows with that role, `step_output`, `step_summary`, or `synthesis`. An absent or empty `role` MUST select each row. A different value MUST give 400 `validation_error` with the field error under `role`, and the server MUST then send no ledger read. The filter applies to `total` and to `extensionCounts`, as each filter does. A `step_output` row of a session carries no run. Thus with `role=step_output` and no `runId`, `total` is equal to the sum of the `artifactCount` of the runs of the analysis and the count of the `step_output` rows of the sessions.

The `sort` query value MUST select the order. `path` orders by the path, and it is the default. `recent` orders by `createdAt`, newest first, and the path breaks a tie. An absent or empty `sort` MUST select the default. A different value MUST give 400 `validation_error` with the field error under `sort`.

Each request MUST send one paged read of the harness ledger, with the limit and the offset of the page. The count of its statements MUST NOT depend on the page size. The route needs the harness runtime, thus it MUST answer 503 `unavailable` before the phase is `ready`. A failed ledger read MUST give 500 `internal_error`.

#### Scenario: The volcano figures of each run

- **GIVEN** analysis `a1` with a volcano figure in run `r1`, a volcano figure in run `r2`, and a volcano table of the type `output`
- **WHEN** a client sends `GET /api/v1/analyses/a1/artifacts?fileType=figure&q=volcano`
- **THEN** the server answers with the two figures, each with its `runId` and its `stepId`, and `total` is 2

#### Scenario: An absolute path for each item

- **GIVEN** analysis `a1` whose workspace folder has the canonical path `<W>`, and the ledger row `runs/r1/s1/figures/volcano.png`
- **WHEN** a client lists the artifacts of `a1`
- **THEN** the item has `path` `runs/r1/s1/figures/volcano.png` and `absolutePath` `<W>/runs/r1/s1/figures/volcano.png`
- **AND** `GET /api/v1/fs/read?path=<W>/runs/r1/s1/figures/volcano.png` gives the bytes of the figure

#### Scenario: A workspace folder that the server cannot locate

- **GIVEN** analysis `a1` whose anchor folder is gone, and a ledger with rows for `a1`
- **WHEN** a client lists the artifacts of `a1`
- **THEN** the server answers 200, and each item has `absolutePath` `null`

#### Scenario: The newest artifacts first

- **WHEN** a client sends `GET /api/v1/analyses/a1/artifacts?sort=recent`
- **THEN** the item with the newest `createdAt` comes first

#### Scenario: A bad sort value

- **WHEN** a client sends `GET /api/v1/analyses/a1/artifacts?sort=size`
- **THEN** the server answers 400 `validation_error` with a field error under `sort`

#### Scenario: The run outputs of an analysis

- **GIVEN** analysis `a1` with two run outputs and the synthesis of run `r1`, and one run output of run `r2`
- **WHEN** a client sends `GET /api/v1/analyses/a1/artifacts?role=step_output`
- **THEN** the server sends one ledger read with the role `step_output`
- **AND** it answers with the three run outputs, and `total` is 3

#### Scenario: A bad role value

- **WHEN** a client sends `GET /api/v1/analyses/a1/artifacts?role=output`
- **THEN** the server answers 400 `validation_error` with a field error under `role`
- **AND** the server sends no ledger read

#### Scenario: One read for each page

- **WHEN** a client sends `GET /api/v1/analyses/a1/artifacts?page=2&perPage=50`
- **THEN** the server sends one ledger read with the limit 50 and the offset 100

#### Scenario: A link finds the run of a file

- **GIVEN** analysis `a1` with `runs/r1/s1/output/de.csv` and `runs/r2/s1/output/de.csv.bak`
- **WHEN** a client sends `GET /api/v1/analyses/a1/artifacts?path=runs/r1/s1/output/de.csv`
- **THEN** the server answers with that one item, with `runId` `r1` and `stepId` `s1`, and `total` is 1

#### Scenario: The figures of a run by their extensions

- **GIVEN** run `r1` of analysis `a1` with `runs/r1/s1/figures/a.PNG`, `runs/r1/s1/figures/b.svg`, and `runs/r1/s1/output/c.csv`
- **WHEN** a client sends `GET /api/v1/analyses/a1/artifacts?runId=r1&extension=png,%20SVG,`
- **THEN** the server sends one ledger read with the extensions `png` and `svg`
- **AND** it answers with the two figures, and `total` is 2

#### Scenario: The count of each extension of a run

- **GIVEN** run `r1` of analysis `a1` with two PNG files, one CSV file, and the file `README`
- **WHEN** a client sends `GET /api/v1/analyses/a1/artifacts?runId=r1&perPage=1`
- **THEN** the server answers with one item, and `total` is 4
- **AND** `extensionCounts` is `[{ "extension": "csv", "count": 1 }, { "extension": "png", "count": 2 }, { "extension": null, "count": 1 }]`

#### Scenario: The kind and the language of each row

- **GIVEN** analysis `a1` with the rows `runs/r1/s1/scripts/de.R`, `runs/r1/s1/figures/a.webp`, and `runs/r1/s1/output/notes.xyz`
- **WHEN** a client lists the artifacts of `a1`
- **THEN** `de.R` has the kind `code` and the language `r`
- **AND** `a.webp` has the kind `figure` and the language `text`
- **AND** `notes.xyz` has the kind `null` and the language `text`

#### Scenario: A file of a report session names its session

- **GIVEN** a report session `r-1` that wrote the derived table `report-sessions/r-1/derived/by_group.csv`, and a run `r1` with one output
- **WHEN** a client sends `GET {A}/artifacts?role=step_output`
- **THEN** the item of the table has `ownerKind` `thread`, `threadId` `r-1`, and `runId` and `stepId` `null`
- **AND** the item of the run output has `ownerKind` `run`, `runId` `r1`, and `threadId` `null`

#### Scenario: A store of a step in the artifact list

- **GIVEN** a step that wrote the Zarr store `output/cells.zarr` with 21 files
- **WHEN** a client lists the artifacts of its run
- **THEN** one entry stands for the store, with `dataset` of the kind `zarr` and 21 files, and no entry stands for a chunk

#### Scenario: A file with a note, and a file with none

- **GIVEN** a run with the file `volcano.png`, whose note is `Volcano plot of the treated samples against the controls.`, and the file `run.log` with no note
- **WHEN** a client lists the artifacts of the run
- **THEN** `note` of `volcano.png` is that sentence, and `note` of `run.log` is `null`

#### Scenario: A note with a short title

- **GIVEN** a file whose note has the title `Volcano plot` and a description
- **WHEN** a client lists the artifacts
- **THEN** `note` of the file is `Volcano plot`

#### Scenario: A file of a group

- **GIVEN** 40 figures with one note for the group, and no note for each figure
- **WHEN** a client lists the artifacts
- **THEN** `note` of each figure is `null`

#### Scenario: The notes cannot be read

- **WHEN** the list of the artifacts is read and the read of the notes fails
- **THEN** the server answers 500 `internal_error`

#### Scenario: The results of an analysis

- **GIVEN** a run with `de.csv`, `volcano.html`, `de.py`, and `params.json`
- **WHEN** a client lists the artifacts of the analysis
- **THEN** `total` is 4 and `results` is 2, and `isResult` is true for `de.csv` and `volcano.html` only

### Requirement: The run list finds the runs by a text

`GET {A}/runs` MUST take the query value `q`. It MUST select the runs whose run id holds the text, and the runs whose plan title holds the text. The match MUST have no regard to case, and each character of `q` MUST match only itself. The plan title is the `title` of the stored plan of the run. Thus a run with no plan, or with a plan that is gone, matches by its run id only. An absent or empty `q` MUST select each run.

`q` MUST narrow the runs that the other query values select:

- With `active=true`, the server selects the running runs that `q` selects. It ignores `threadId`, as it does with no `q`.
- With `threadId` and no `active=true`, the server selects the runs of the thread that `q` selects.
- With neither value, the server selects each run of the analysis that `q` selects.

The filter MUST apply before the page, and the order of the runs MUST stay newest first. With `active=true` or with no `threadId`, `total` MUST count the runs that the filters select. With `threadId` and no `active=true`, `total` is a lower bound. It counts the selected runs up to the end of the page, plus one when a later page has a selected run.

The harness ledger MUST do the filter. The route MUST NOT read a run that `q` does not select, and it MUST NOT filter a page after the read.

#### Scenario: A text finds a run by its title

- **GIVEN** analysis `a1` with run `r1` of the plan titled "Differential expression" and run `r2` of the plan titled "Pathway enrichment"
- **WHEN** a client sends `GET /api/v1/analyses/a1/runs?q=PATHWAY`
- **THEN** the server answers with `r2` only, with its `planTitle`, and `total` is 1

#### Scenario: A text finds a run by a part of its id

- **GIVEN** analysis `a1` with run `5f3a9c` and run `7b21e0`
- **WHEN** a client sends `GET /api/v1/analyses/a1/runs?q=3a9`
- **THEN** the server answers with run `5f3a9c` only

#### Scenario: The text selects the runs before the page

- **GIVEN** analysis `a1` with 150 runs whose plan title holds "volcano", and 300 newer runs whose title does not
- **WHEN** a client sends `GET /api/v1/analyses/a1/runs?q=volcano&perPage=100`
- **THEN** the server answers with the 100 newest runs that match, `total` is 150, and `hasMore` is true

#### Scenario: The text combines with the active runs

- **GIVEN** analysis `a1` with a running run and a completed run whose plan titles hold "volcano"
- **WHEN** a client sends `GET /api/v1/analyses/a1/runs?active=true&q=volcano`
- **THEN** the server answers with the running run only, and `total` is 1

#### Scenario: The active runs take precedence over the thread

- **GIVEN** analysis `a1` with a running run `r1` in thread `t2` whose plan title holds "volcano"
- **WHEN** a client sends `GET /api/v1/analyses/a1/runs?active=true&threadId=t1&q=volcano`
- **THEN** the server answers with `r1`, and `total` is 1

#### Scenario: An empty text selects each run

- **WHEN** a client sends `GET /api/v1/analyses/a1/runs?q=`
- **THEN** the server answers with the same runs and the same `total` as with no `q`

### Requirement: A run summary gives the artifact count of the run

Each run of `GET {A}/runs` and the run of `GET {A}/run/:runId` MUST carry `artifactCount`, the count of the step outputs that the run registered. A run with no step output MUST give 0. This is the count of the run-completed card. Each run MUST also carry `resultCount`, the count of these outputs that are a result.

The runs of one page MUST get their counts from one grouped read of the harness, whatever the page size. A failed count read MUST NOT fail the response. Then `artifactCount` and `resultCount` MUST be absent on each run of the response, and the failure MUST go to the log.

#### Scenario: The counts of a page of runs

- **GIVEN** run `r1` with 3 step outputs and run `r2` with none
- **WHEN** a client lists the runs of the analysis
- **THEN** `r1` has `artifactCount` 3 and `r2` has `artifactCount` 0
- **AND** the server sends one count read for the page

#### Scenario: A failed count read

- **GIVEN** a count read that fails
- **WHEN** a client lists the runs of the analysis
- **THEN** the server answers 200, and no run has `artifactCount`

### Requirement: A run summary gives the step counts of the run

Each run of `GET {A}/runs` and the run of `GET {A}/run/:runId` MUST carry `doneSteps`, `runningSteps`, and `totalSteps`. The counts come from the step ledger of the run:

- `doneSteps`: the steps that completed
- `runningSteps`: the steps that run now
- `totalSteps`: each step of the ledger of the run, the synthesis step included

A step that waits counts in `totalSteps` only. A run with no step in the ledger MUST give 0 for each count. The rule for `doneSteps` and `totalSteps` is the rule of the analysis summary.

The runs of one page MUST get their counts from one grouped read of the harness, whatever the page size. A failed count read MUST NOT fail the response. Then the three counts MUST be absent on each run of the response, and the failure MUST go to the log.

#### Scenario: The step counts of a page of runs

- **GIVEN** run `r1` with two steps that completed, one step that runs, and two steps that wait, and run `r2` with no step
- **WHEN** a client lists the runs of the analysis
- **THEN** `r1` has `doneSteps` 2, `runningSteps` 1, and `totalSteps` 5
- **AND** `r2` has `doneSteps` 0, `runningSteps` 0, and `totalSteps` 0
- **AND** the server sends one step count read for the page

#### Scenario: A failed step count read

- **GIVEN** a step count read that fails
- **WHEN** a client lists the runs of the analysis
- **THEN** the server answers 200, and no run has `doneSteps`, `runningSteps`, or `totalSteps`

### Requirement: The server gives the synthesis of a run

`GET {A}/run/:runId/synthesis` MUST give `{ status, reason, synthesis }`:

- `status` is the synthesis outcome of the run row: `produced`, `skipped_no_summaries`, `skipped_blocker`, `failed`, or `null` when the row records no outcome.
- `reason` is the synthesis reason of the run row, or `null`.
- `synthesis` is the flat `data-run-synthesis` part of the synthesis record of the run, with the references of each finding. It is the part that the run stream carries.

The run row is the authority on whether a synthesis exists. Thus the server MUST read the record only when `status` is `produced`, and `synthesis` MUST be `null` for each other status. When `status` is `produced`, `synthesis` MUST be `null` in these cases, and the server MUST log a warning:

- the workspace folder of the analysis does not resolve, or does not exist
- the record is absent, is not readable, holds more than 1 MiB, or fails the stored synthesis schema

One read of the record of a run MUST be in flight at one time: a request that comes while a read of the same analysis and run is in flight MUST wait for that read and give its result. Thus a client that tries the request again after its deadline adds no read.

A run of a different analysis, and an id that names no run, MUST get 404 `not_found`. The route needs the harness runtime, thus it MUST answer 503 `unavailable` before the phase is `ready`. A failed read of the run row MUST give 500 `internal_error`.

#### Scenario: A produced synthesis

- **GIVEN** run `r1` whose synthesis outcome is `produced`, with its record on disk
- **WHEN** a client sends `GET /api/v1/analyses/a1/run/r1/synthesis`
- **THEN** the server answers with `status` `produced` and the synthesis part, and each finding has its references

#### Scenario: A skipped synthesis

- **GIVEN** run `r1` whose synthesis outcome is `skipped_blocker` with a reason
- **WHEN** a client reads the synthesis of `r1`
- **THEN** the server answers with `status` `skipped_blocker`, the reason, and `synthesis` `null`

#### Scenario: A record in a folder that is not writable

- **GIVEN** run `r1` whose outcome is `produced`, with its record in a workspace folder that is readable but not writable
- **WHEN** a client reads the synthesis of `r1`
- **THEN** the server answers with the synthesis part

#### Scenario: A produced outcome with no record

- **GIVEN** run `r1` whose outcome is `produced`, and whose record is gone from the disk
- **WHEN** a client reads the synthesis of `r1`
- **THEN** the server answers 200 with `status` `produced` and `synthesis` `null`

#### Scenario: A run of a different analysis

- **WHEN** a client reads the synthesis of a run of analysis `a2` under analysis `a1`
- **THEN** the server answers 404 `not_found`

#### Scenario: A retry joins the read in flight

- **GIVEN** run `r1` whose outcome is `produced`, and a read of its record that does not end
- **WHEN** a client reads the synthesis of `r1` two more times
- **THEN** the server has one read of the record in flight, and each request gets the result of that read when it ends

### Requirement: The server gives the methods of the steps of a run

`GET {A}/run/:runId/methods` MUST give `{ steps }`. Each entry holds a `stepId` and the `methods` of that step. The host builds the methods on read, from the grounding of the plan step, the claim views that the plan keeps, and the templates that the step rendered. A template can come from any template source. The query value `stepId` MUST select the steps, and it can repeat. With no `stepId`, the server MUST give each step of the plan of the run. A step with no grounding and no rendered template MUST be absent.

The methods MUST hold only the facts that the plan card and the report already show: the grounding status, the snapshot digest, the claim ids with their titles and strengths, the sources, the departures, the license, and the rendered templates. They MUST NOT hold the statement of a claim, the body of a template, or a path on the host.

A run of a different analysis, and an id that names no run, MUST get 404 `not_found`. The route needs the harness runtime, thus it MUST answer 503 `unavailable` before the phase is `ready`. A failed read of the run row, the plan, or the artifact ledger MUST give 500 `internal_error`.

#### Scenario: The methods of one step

- **GIVEN** run `r1` of plan `pln-0000000a`, whose step `T1S1` is grounded and rendered a template
- **WHEN** a client sends `GET /api/v1/analyses/a1/run/r1/methods?stepId=T1S1`
- **THEN** the server answers with the methods of `T1S1`: its claims, its sources, and its template

#### Scenario: A run of a different analysis

- **WHEN** a client reads the methods of a run of analysis `a2` under analysis `a1`
- **THEN** the server answers 404 `not_found`, and it reads no methods

### Requirement: A run read gives the plan of the run

Each run of `GET {A}/runs` and the run of `GET {A}/run/:runId` MUST carry `planId`. It is the plan id of the run row, or `null` for a run with no plan. The list MUST send no read for this field.

`GET {A}/run/:runId` MUST carry `plan`, as `{ planId, steps }`. `steps` MUST hold one entry for each step of the stored plan, in the order of the plan. Each entry MUST carry these fields:

- `id`, the step id
- `name`, the step name
- `agent`, the agent of the step, or `"unknown"` when the plan names no agent
- `dependsOn`, the step ids that the step depends on
- `level`, the level of the step in the plan graph, as the `data-dag-state` part gives it

`plan` MUST be `null` in these cases:

- the run has no plan
- the plan is gone, or its read failed
- the plan document fails the stored plan schema, or its steps do not form a valid graph

A plan step with no ledger row MUST be in `plan.steps`, and it MUST NOT be in `steps`. Such a step did not start. The server MUST read the stored plan one time for each request. A failed plan read MUST NOT fail the response.

#### Scenario: The plan graph of a finished run

- **GIVEN** run `r1` of plan `p1`, with steps `T1S1` and `T1S2`, where `T1S2` depends on `T1S1`
- **WHEN** a client sends `GET /api/v1/analyses/a1/run/r1`
- **THEN** `planId` is `p1`, and `plan.steps` gives `T1S1` at level 0 and `T1S2` at level 1, each with its agent and its dependencies

#### Scenario: A plan step that did not start

- **GIVEN** run `r1` whose plan has step `T1S2`, and no ledger row of `T1S2`
- **WHEN** a client reads run `r1`
- **THEN** `plan.steps` has `T1S2`, and `steps` does not have it

#### Scenario: A run whose plan is gone

- **GIVEN** run `r1` with plan id `p1`, and no stored plan `p1`
- **WHEN** a client reads run `r1`
- **THEN** the server answers 200, `planId` is `p1`, and `plan` is `null`

#### Scenario: The plan id of each run of a list

- **GIVEN** run `r1` of plan `p1`, and run `r2` with no plan
- **WHEN** a client lists the runs of the analysis
- **THEN** `r1` has `planId` `p1`, and `r2` has `planId` `null`

### Requirement: The server lists the plans of an analysis

`GET {A}/plans` MUST give one page of the plans of the analysis in the list shape, with the key `plans`. The items MUST be in the order of the creation time, newest first, and the plan id MUST break a tie, highest first. Thus the first item of page 0 is the latest plan of the analysis. Each item MUST carry these fields:

- `planId`, the id of the plan
- `createdAt`, the creation time of the plan, ISO 8601
- `title`, the title of the plan with the spaces at the start and the end removed. It is `null` when the plan has no title or an empty title. This is the rule of the `planTitle` of a run summary.
- `parentPlanId`, the plan that this plan revised, or `null` for a first plan
- `supersededBy`, the newest plan of the analysis that revised this plan, or `null`. It is the `supersededBy` of `GET {A}/plans/:planId`.
- `newestRunId`, the id of the newest run of the plan, or `null` for a plan with no run. It is the first id of the `runIds` of `GET {A}/plans/:planId`.

`total` MUST count each plan of the analysis. The list MUST give each plan of the analysis, also a plan whose document gives no `data-plan` part. The list has no filter by thread. A plan of a different analysis MUST NOT be an item.

Each request MUST send one paged read of the harness plan store, with the limit and the offset of the page. The count of its statements MUST NOT depend on the page size. The route needs the harness runtime, thus it MUST answer 503 `unavailable` before the phase is `ready`. A failed read MUST give 500 `internal_error`.

#### Scenario: The latest plan in one request

- **GIVEN** plan `pln-0000000a` of analysis `a1`, and plan `pln-0000000b` that revised it later
- **WHEN** a client sends `GET /api/v1/analyses/a1/plans?perPage=1`
- **THEN** the one item is `pln-0000000b`, with `parentPlanId` `pln-0000000a` and `supersededBy` `null`
- **AND** `total` is 2, and `hasMore` is `true`

#### Scenario: An older plan carries its superseded mark

- **GIVEN** the plans of the scenario above
- **WHEN** a client sends `GET /api/v1/analyses/a1/plans?page=1&perPage=1`
- **THEN** the one item is `pln-0000000a`, with `supersededBy` `pln-0000000b`
- **AND** `hasMore` is `false`

#### Scenario: The newest run of each plan

- **GIVEN** plan `p1` with runs `r1` and `r2`, where `r2` started later, and plan `p2` with no run
- **WHEN** a client lists the plans of the analysis
- **THEN** `p1` has `newestRunId` `r2`, and `p2` has `newestRunId` `null`

#### Scenario: The title of a plan

- **GIVEN** a plan with the stored title `  Liver DE  `, and a plan with no title
- **WHEN** a client lists the plans of the analysis
- **THEN** the first plan has the title `Liver DE`, and the second plan has the title `null`

#### Scenario: One read for each page

- **WHEN** a client sends `GET /api/v1/analyses/a1/plans?page=2&perPage=50`
- **THEN** the server sends one read of the plan store with the limit 50 and the offset 100

#### Scenario: The list before the runtime is ready

- **WHEN** a client sends `GET /api/v1/analyses/a1/plans` before the phase is `ready`
- **THEN** the server answers 503 `unavailable`, and it sends no read

### Requirement: The server gives one plan with its lineage and its runs

`GET {A}/plans/:planId` MUST give `{ plan, parentPlanId, supersededBy, runIds, hasMoreRuns }`:

- `plan` is the `data-plan` part of the stored plan, with the title of the plan. It is `null` when the plan document does not give a part, and the server MUST then log a warning.
- `parentPlanId` is the id of the plan that this plan revised, or `null`.
- `supersededBy` is the id of the newest plan of the analysis that revised this plan, or `null`.
- `runIds` holds the ids of the runs of the plan, newest first. It holds at most 100 ids.
- `hasMoreRuns` is `true` when the plan has more than 100 runs, else `false`.

The server MUST send at most two harness reads for each request, whatever the count of the runs of the plan.

A plan of a different analysis, and an id that names no plan, MUST get 404 `not_found`. A plan whose document does not give a part is not absent, thus it MUST get 200 with its lineage and its runs. The route needs the harness runtime, thus it MUST answer 503 `unavailable` before the phase is `ready`. A failed read MUST give 500 `internal_error`.

#### Scenario: A revised plan names the newer plan

- **GIVEN** plan `pln-0000000a`, and plan `pln-0000000b` that revised it
- **WHEN** a client sends `GET /api/v1/analyses/a1/plans/pln-0000000a`
- **THEN** `supersededBy` is `pln-0000000b`, and `parentPlanId` is `null`

#### Scenario: The revision names its parent

- **WHEN** a client reads plan `pln-0000000b`
- **THEN** `parentPlanId` is `pln-0000000a`, and the `plan` part has the same `parentPlanId`

#### Scenario: The runs of a plan

- **GIVEN** plan `p1` with runs `r1` and `r2`, where `r2` started later
- **WHEN** a client reads plan `p1`
- **THEN** `runIds` is `r2`, then `r1`

#### Scenario: A plan of a different analysis

- **WHEN** a client reads a plan of analysis `a2` under analysis `a1`
- **THEN** the server answers 404 `not_found`

#### Scenario: A plan whose document does not parse

- **GIVEN** plan `p1` with runs, whose document fails the stored plan schema
- **WHEN** a client reads plan `p1`
- **THEN** the server answers 200, `plan` is `null`, and `runIds` gives the runs of `p1`

#### Scenario: A plan with more runs than the limit

- **GIVEN** plan `p1` with 101 runs
- **WHEN** a client reads plan `p1`
- **THEN** `runIds` holds the 100 newest ids, and `hasMoreRuns` is `true`

### Requirement: The server approves a plan by its id

`POST {A}/plans/:planId/approve` MUST approve the plan through the approval of the harness runtime, with the body `{ threadId, newestRunId }`. The server gives the local identity and the local auth, as the chat turn does. The route MUST NOT call a model.

`newestRunId` is the newest run of the plan that the client saw: the first id of the `runIds` of `GET {A}/plans/:planId`. It is `null` when that list was empty. The server MUST give it to the approval of the harness, which compares it with the newest run of the plan.

The route MUST answer in this order:

1. 503 `draining` while the server stops, before it reads the body.
2. 400 `validation_error` for a body with no non-empty `threadId`, or with a `newestRunId` that is absent, empty, or not a string or `null`. The same code answers a `threadId` that the harness refuses as an id.
3. 409 `busy` while a chat turn of the registry runs on the thread. The details carry `reasons: ["chat_turn"]`.
4. The outcome of the approval, below.

A success MUST answer 201 with `{ planId, runId, started, message }`. `started: false` means that the approval started no run. Then a run of the plan is active, or the newest run of the plan is not `newestRunId`, and `runId` names that run. The approval then records nothing, and `message` is `null`. Otherwise `message` is the record of the approval, with the shape of a message of `GET {T}/messages` and with no creation time. A success that started the run MUST note the activity of the analysis.

A refusal MUST answer as follows:

- 404 `not_found` for an unknown thread, an archived thread, an older conversation of the analysis, or a thread of a different analysis
- 404 `not_found` for an unknown plan, or a plan of a different analysis
- 404 `not_found` for a `newestRunId` that is not `null` when the plan has no run
- 409 `conflict` with `details.reason` for each other refusal: `superseded`, `plan_invalid`, `packages_missing`, `agent_unavailable`, `template_not_shared`, `not_authorized`, and `suspended`
- 500 `internal_error` for a failed store read or write, and for a failed start of the workflow

A `superseded` refusal MUST carry `details.supersededBy`, the id of the newest plan that revised the plan. A `plan_invalid` refusal carries `details.errors`. A `packages_missing` refusal carries `details.missing` and `details.collisions`, and `details.unavailable` when the store cannot answer. A `template_not_shared` refusal carries `details.template` and `details.owner`. The catalog of the CLI never gives this refusal, because each template belongs to the user of the install. A `not_authorized` refusal MUST carry the `details.kind` of the launch refusal of the harness, `failed` or `credential`. A `failed` refusal also carries `details.transient`. Thus a client can tell a credential failure and a transient failure from a refusal.

The route needs the harness runtime, thus it MUST answer 503 `unavailable` before the phase is `ready`.

#### Scenario: A click on Approve starts the run

- **GIVEN** plan `pln-0000000a` of analysis `a1`, a live thread `t1`, and no run of the plan
- **WHEN** a client sends `POST /api/v1/analyses/a1/plans/pln-0000000a/approve` with `{ "threadId": "t1", "newestRunId": null }`
- **THEN** the server answers 201 with the plan id, a new run id, `started: true`, and the record message

#### Scenario: A second click names the active run

- **GIVEN** plan `pln-0000000a` with the active run `r1`
- **WHEN** a client approves `pln-0000000a` with the `newestRunId` `r1`
- **THEN** the server answers 201 with the run id `r1`, `started: false`, and `message: null`

#### Scenario: A stale view names the newest run

- **GIVEN** plan `pln-0000000a` with the run `r1`, which ended
- **WHEN** a client approves `pln-0000000a` with the `newestRunId` `null`
- **THEN** the server answers 201 with the run id `r1`, `started: false`, and `message: null`, and no run starts

#### Scenario: A view of the newest run runs the plan again

- **GIVEN** plan `pln-0000000a` with the run `r1`, which ended
- **WHEN** a client approves `pln-0000000a` with the `newestRunId` `r1`
- **THEN** the server answers 201 with a new run id, `started: true`, and the record message

#### Scenario: A view of a run that the plan does not have is not found

- **GIVEN** plan `pln-0000000a` with no run
- **WHEN** a client approves `pln-0000000a` with the `newestRunId` `r9`
- **THEN** the server answers 404 `not_found`, and no run starts

#### Scenario: A body with no newest run id is refused

- **WHEN** a client approves a plan with the body `{ "threadId": "t1" }`
- **THEN** the server answers 400 `validation_error`, and no run starts

#### Scenario: A replaced plan is a conflict

- **GIVEN** plan `pln-0000000a`, and plan `pln-0000000b` that revised it
- **WHEN** a client approves `pln-0000000a`
- **THEN** the server answers 409 `conflict` with `details.reason` `superseded` and `details.supersededBy` `pln-0000000b`

#### Scenario: A running turn holds the thread

- **GIVEN** a chat turn that runs on thread `t1`
- **WHEN** a client approves a plan on `t1`
- **THEN** the server answers 409 `busy`, and no run starts

#### Scenario: An unknown thread is not found

- **WHEN** a client approves a plan on a thread id that analysis `a1` does not hold
- **THEN** the server answers 404 `not_found`

#### Scenario: A stop refuses an approval

- **GIVEN** a server that stops
- **WHEN** a client approves a plan
- **THEN** the server answers 503 `draining`, and no run starts

### Requirement: The transcript read gives one page of turns

`GET {T}/messages` MUST give one page of the transcript of the thread. A page holds whole turns, and the pages go from the newest turn to the oldest turn.

The read MUST take these query values:

- `limit`: the maximum count of turns in the page. The default is 20, and the maximum is 100. A value that is absent, or that is not a positive integer, MUST give 20, and it MUST NOT give a 400. A larger value MUST give 100.
- `before`: the cursor that an earlier page of the same thread gave. With no `before`, the read MUST give the newest page. A value that is not a decimal integer from 0 to the largest safe integer MUST give 400 `validation_error`. An empty value is such a value.

The response MUST be `{messages, total, page, perPage, hasMore, before}`:

- `messages` holds the messages of the turns of the page, in chat order: the oldest turn first.
- `before` is the cursor of the next older page, as a string. It is `null` when the page holds the start of the session.
- `total` is the count of the turns of the page, and `page` is 0.
- `perPage` is the limit that the server applied.
- `hasMore` is true when `before` is not `null`.

A cursor is opaque. A client sends back the `before` of a page, and it does not make a cursor.

The server MUST read from the store only the turns of the page. Thus a request costs about the same for a long thread and for a short thread. A thread with no live row MUST give 404 `not_found`. A failed read of the store MUST give 500 `internal_error`.

#### Scenario: A read with no cursor gives the newest turns

- **GIVEN** a thread of 30 turns
- **WHEN** a client sends `GET {T}/messages`
- **THEN** the messages are the messages of the newest 20 turns, in chat order
- **AND** `total` is 20, `perPage` is 20, `hasMore` is true, and `before` is not `null`

#### Scenario: The cursor of a page gives the turns before it

- **GIVEN** a thread of 30 turns, and the `before` of its newest page of 20 turns
- **WHEN** a client sends `GET {T}/messages?before=<that cursor>`
- **THEN** the messages are the messages of the oldest 10 turns, in chat order
- **AND** `total` is 10, `hasMore` is false, and `before` is `null`

#### Scenario: A short thread fits in one page

- **GIVEN** a thread of 3 turns
- **WHEN** a client sends `GET {T}/messages`
- **THEN** the messages are the messages of the 3 turns, `hasMore` is false, and `before` is `null`

#### Scenario: The limit has a maximum and a default

- **WHEN** a client sends `GET {T}/messages?limit=500`, and then `GET {T}/messages?limit=abc`
- **THEN** the first response has `perPage` 100, and the second response has `perPage` 20

#### Scenario: A bad cursor is refused

- **WHEN** a client sends `GET {T}/messages?before=abc`
- **THEN** the server answers 400 with the error `validation_error`, and it reads no turn

#### Scenario: The server reads only the turns of the page

- **GIVEN** a thread of 500 turns
- **WHEN** a client sends `GET {T}/messages?limit=20`
- **THEN** the server reads the 20 newest turns from the store, and no other turn

#### Scenario: A thread with no row

- **WHEN** a client sends `GET {T}/messages` for a thread that has no live row
- **THEN** the server answers 404 with the error `not_found`

### Requirement: The server lists and resumes paused work

`GET {A}/paused-work` MUST give the paused work of the analysis from `work.list` of the harness, with the analysis id. Each item MUST carry the work id, the kind, the analysis id, and the thread of a turn. It MUST carry each waiting workflow with its waiter, its state, its cause, its attempt, its next retry, and the start of the wait. For the cause `credential`, the item MUST carry the remedy that the server knows for a failed turn.

The waiter names what waits: the turn, a sub-agent with its agent id, a step with its step id, the synthesis, or the run at its charge gate. A wait that started before the harness recorded the waiter has no waiter, and its waiting workflow MUST then omit the waiter.

`POST {A}/paused-work/:workId/resume` MUST resume the work through `work.resume`, with the session of the server. It MUST give 200 with the count of the resumed workflows. It MUST give 404 when the analysis has no such paused work. With no runtime, the two routes give 503.

The stop of paused work MUST use the existing routes: the abort of a turn, and the cancel of a run.

#### Scenario: A client resumes a paused run

- **GIVEN** a run of the analysis whose step waits in `paused`
- **WHEN** a client sends `POST {A}/paused-work/:workId/resume` with the run id
- **THEN** the server gives 200 with one workflow, and the step sends its request again

#### Scenario: A credential pause carries its remedy

- **GIVEN** a turn that waits in `paused` with the cause `credential`, and a provider login that is dead
- **WHEN** a client sends `GET {A}/paused-work`
- **THEN** the item of the turn carries the remedy to sign in again

#### Scenario: Two waiting steps name their steps

- **GIVEN** a run of the analysis whose steps `s1` and `s2` wait in `paused`
- **WHEN** a client sends `GET {A}/paused-work`
- **THEN** the item of the run holds two waiting workflows, with the waiters `{ kind: "step", stepId: "s1" }` and `{ kind: "step", stepId: "s2" }`, and each has the start of its wait

#### Scenario: A wait from before the upgrade has no waiter

- **GIVEN** a run of the analysis whose waiting workflow has no waiter in the harness
- **WHEN** a client sends `GET {A}/paused-work`
- **THEN** the waiting workflow of the run has no waiter, and the item stays in the list

#### Scenario: An unknown work id

- **WHEN** a client sends `POST {A}/paused-work/:workId/resume` with an id that no paused work has
- **THEN** the server gives 404

### Requirement: The server holds paused work

`POST {A}/paused-work/:workId/hold` MUST hold the work through `work.hold`, with the session of the server. It MUST give 200 with the count of the waits in `retrying` that the hold moved to `paused`. It MUST give 404 when the analysis has no such paused work, and 503 with no runtime.

#### Scenario: A hold of a run that waits to retry

- **GIVEN** a run with one wait in `retrying` and one wait in `paused`
- **WHEN** a client sends `POST {A}/paused-work/:workId/hold` with the run id
- **THEN** the server answers 200 with the count 1

### Requirement: The server lists the paused work of each analysis

`GET /api/v1/paused-work` MUST give the paused work of each analysis from one `work.list` call of the harness with no analysis id. An item MUST have the shape of an item of `GET {A}/paused-work`, with the same remedy rule. Each item MUST carry the analysis id of its work. The body MUST have the list shape with the key `pausedWork`, and the route MUST take `page` and `perPage` by the list rule.

The route MUST leave out the work of an analysis that has no SQLite row, because no `{A}` route can resume or stop that work. The count of the reads of one request MUST NOT depend on the count of analyses or of work. The store reads are the one `work.list` call and at most one SQLite read of the analysis rows.

The route reads Postgres, thus it MUST answer 503 `unavailable` until the phase is `ready`. A failed read MUST give 500 `internal_error`, and the failure MUST go to the log. The route is not under `/api/v1/analyses/:analysisId`, thus it takes no instance lock.

#### Scenario: The paused work of two analyses

- **GIVEN** a turn of the analysis `a1` that waits in `paused`, and a run of the analysis `a2` whose step `s1` waits in `paused`
- **WHEN** a client sends `GET /api/v1/paused-work`
- **THEN** the server calls `work.list` one time with no analysis id
- **AND** `pausedWork` holds the turn with the analysis id `a1` and the run with the analysis id `a2`, and `total` is 2
- **AND** the waiting workflow of the run has the waiter `{ kind: "step", stepId: "s1" }`

#### Scenario: No paused work

- **GIVEN** no work that waits in any analysis, and a run of the analysis `a1` that runs
- **WHEN** a client sends `GET /api/v1/paused-work`
- **THEN** the server answers 200 with `{pausedWork: [], total: 0, page: 0, perPage: 100, hasMore: false}`

#### Scenario: The paused work of an analysis with no row

- **GIVEN** a run that waits in `paused` in an analysis id that has no SQLite row
- **WHEN** a client sends `GET /api/v1/paused-work`
- **THEN** `pausedWork` does not hold the run

#### Scenario: The list during the boot

- **GIVEN** a server whose phase is `starting`
- **WHEN** a client sends `GET /api/v1/paused-work`
- **THEN** the server answers 503 `unavailable`

### Requirement: The server gives the pins of the picker for the machine

`GET /api/v1/fs/pins` MUST give the pins in the list shape with the key `pins`, oldest pin first. A pin is a fact of the machine, thus the list MUST NOT depend on `analysisId`. Each pin MUST give `id`, `createdAt`, `updatedAt`, `path`, `label`, `isDir`, and `absolutePath`. `absolutePath` is the real path of `path`, or `null` when the server cannot resolve it. Such a pin MUST stay in the list, and the route MUST still answer 200. The server MUST resolve the paths of a page in a queue of fixed width.

#### Scenario: A pin shows in each analysis

- **GIVEN** a pin of `/Volumes/lab-share/references` that a client made with `analysisId=a1`
- **WHEN** a client lists the pins with `analysisId=a2`
- **THEN** the list holds the pin

#### Scenario: A pin of a deleted folder

- **GIVEN** a pin of the folder `/data/old`, and the folder is then deleted
- **WHEN** a client lists the pins
- **THEN** the server answers 200, and the pin has `path` `/data/old` and `absolutePath` `null`

#### Scenario: The order of the pins

- **GIVEN** a pin of `/b`, and then a pin of `/a`
- **WHEN** a client lists the pins
- **THEN** the pin of `/b` comes first

### Requirement: A client pins a path and removes a pin

`POST /api/v1/fs/pins` with the body `{path, label?}` MUST store a pin of the real path of `path`, with `isDir` from the disk. It MUST answer 201 with the pin. A second pin of the same real path MUST keep the first pin, and it MUST answer 200 with that pin. A blank `label` is no label. `DELETE /api/v1/fs/pins/:id` MUST remove the pin and answer 200 with `{deleted: true}`. It MUST answer 404 `not_found` when no pin has the id.

The route MUST answer 400 `validation_error` when `path` is absent, is not absolute, or holds a NUL byte, and when `label` holds more than 256 characters. It MUST answer 404 `not_found` when no entry is at the path. Each other failure of the read of the path MUST give 403 `forbidden`, with the error code of the operating system in `details.code`.

#### Scenario: A pin of a folder

- **GIVEN** the folder `/data/study`
- **WHEN** a client sends `POST /api/v1/fs/pins` with `{path: "/data/study", label: "Study"}`
- **THEN** the server answers 201 with a pin whose `path` is `/data/study`, `label` is `Study`, and `isDir` is true

#### Scenario: A second pin of the same folder

- **GIVEN** a pin of `/data/study`
- **WHEN** a client pins `/data/study/raw/..`
- **THEN** the server answers 200 with the first pin, and the list holds one pin of the folder

#### Scenario: A pin through a link

- **GIVEN** a link `/data/latest` to the folder `/data/study`
- **WHEN** a client pins `/data/latest`
- **THEN** the pin has the `path` `/data/study`

#### Scenario: A pin of a path that does not exist

- **WHEN** a client pins an absolute path at which no entry exists
- **THEN** the server answers 404 `not_found`, and it stores no pin

#### Scenario: A pin of a relative path

- **WHEN** a client sends `POST /api/v1/fs/pins` with `{path: "data"}`
- **THEN** the server answers 400 `validation_error`

#### Scenario: A removal of a pin

- **GIVEN** the pin `p1`
- **WHEN** a client sends `DELETE /api/v1/fs/pins/p1`, and then sends it again
- **THEN** the first answer is 200 with `{deleted: true}`, and the second answer is 404 `not_found`

### Requirement: A client makes a folder in the picker

`POST /api/v1/fs/folders` with the body `{parent, name}` MUST make one empty folder with the name `name` in the real path of `parent`. The server MUST resolve `parent` as it resolves the `path` of a pin. The server MUST use the trimmed `name`. The route MUST answer 201 with the list entry of the new folder, from the same read as `GET /api/v1/fs/list`. The entry MUST have `isSource` false and `origin` null. The server MUST NOT make a missing parent, and it MUST NOT replace an entry.

The route MUST answer with these errors:

- 400 `validation_error` when `parent` is not absolute or holds a NUL byte.
- 400 `validation_error` when the trimmed `name` is empty, is `.` or `..`, holds `/`, `\`, or a NUL byte, or has more than 255 bytes.
- 404 `not_found` when no entry is at `parent`.
- 409 `conflict` when `parent` is not a folder, or when an entry of the name is in the parent.
- 403 `forbidden` for each other failure, with the error code of the operating system in `details.code`, for example `EACCES`, `EPERM`, or `EROFS`.

#### Scenario: A new folder

- **GIVEN** the folder `/data/study`
- **WHEN** a client sends `POST /api/v1/fs/folders` with `{parent: "/data/study", name: " results "}`
- **THEN** the server answers 201 with the entry of the empty folder `/data/study/results`, and `isSource` is false

#### Scenario: An entry of the name exists

- **GIVEN** the file `/data/study/results`
- **WHEN** a client makes the folder `results` in `/data/study`
- **THEN** the server answers 409 `conflict`, and the file does not change

#### Scenario: A parent that does not exist

- **WHEN** a client makes a folder in an absolute path at which no entry exists
- **THEN** the server answers 404 `not_found`, and it makes no folder

#### Scenario: A name of two segments

- **WHEN** a client sends the name `a/b`
- **THEN** the server answers 400 `validation_error`, and it makes no folder

#### Scenario: A parent that the server cannot write

- **GIVEN** a folder that the server user can read but cannot write
- **WHEN** a client makes a folder in it
- **THEN** the server answers 403 `forbidden` with `details.code` `EACCES`

### Requirement: The server records a recent file of the picker

`POST /api/v1/fs/recents` with the body `{path, analysisId?}` MUST record the real path of `path` as a recent file of one scope. The row MUST take `isDir` from the disk, and the route MUST answer 200 with `{recorded: true}`. The scope is the analysis of `analysisId`, or the machine when the body has no `analysisId`. A second post of the same real path in the same scope MUST move its time and add no row. The row MUST hold no kind and no origin. The server MUST NOT record a file without a post of the client.

The path checks and their errors MUST be those of `POST /api/v1/fs/pins`. A body `analysisId` MUST get the guard steps of a query `analysisId`: 404 `not_found` for an unknown analysis, and 409 `locked` when a different live process holds its instance lock. An empty `analysisId` is no analysis.

#### Scenario: A second post moves the file to the top

- **GIVEN** the recent files `a.csv` and then `b.csv` of the machine scope
- **WHEN** a client posts `a.csv` again
- **THEN** a read of the machine scope gives `a.csv` and then `b.csv`, with one entry for each file

#### Scenario: An unknown analysis

- **WHEN** a client posts a file with `analysisId` `nope`, and no analysis has the id `nope`
- **THEN** the server answers 404 `not_found`, and it records nothing

#### Scenario: A deleted analysis

- **GIVEN** analysis `a1` with two recent files
- **WHEN** the analysis row is deleted
- **THEN** the database holds no recent file of `a1`

### Requirement: The server bounds the recent files of each scope

The server MUST keep at most 100 recent files in each scope. A post that records a file MUST then remove the oldest recent files of its scope past that count. A post MUST NOT remove a recent file of a different scope.

#### Scenario: The oldest file goes

- **GIVEN** 100 recent files of analysis `a1`, and 1 recent file of the machine scope
- **WHEN** a client posts a new file with `analysisId=a1`
- **THEN** the scope of `a1` holds 100 files without its oldest file, and the machine scope still holds its file

### Requirement: The server gives the recent files of a scope

`GET /api/v1/fs/recents?analysisId=&limit=` MUST give `{entries}`: the recent files of the scope as list entries, newest first. With no `analysisId`, the scope is the machine. `limit` is a positive integer, with the default 20 and the cap 100. A bad value MUST fall back to the default. The response MUST hold `limit` entries when the scope holds that many files that exist now.

Each entry MUST give the fields of an entry of the folder list, read from the disk at the request. `itemCount` obeys the hidden rule of a list with no `hidden` value. `isSource` and `origin` MUST obey the rules of the folder list. For each request, the server MUST read the sources of the project one time and the ledger at most one time.

A path at which no entry exists now MUST leave the list. The read MUST NOT delete its row, thus the entry comes back when the path exists again. Only the cap of a post removes a row. An entry whose facts the server cannot read for a different reason MUST stay, with `null` facts.

#### Scenario: The newest file first

- **GIVEN** the recent files `a.csv`, then `b.csv`, of the machine scope
- **WHEN** a client sends `GET /api/v1/fs/recents`
- **THEN** the entries are `b.csv` and then `a.csv`, each with the `kind` `table`

#### Scenario: The scopes stay apart

- **GIVEN** the recent file `a.csv` of analysis `a1`, and the recent file `b.csv` of the machine scope
- **WHEN** a client reads the recent files with `analysisId=a1`
- **THEN** the one entry is `a.csv`

#### Scenario: A deleted file

- **GIVEN** the recent files `a.csv` and `b.csv` of the machine scope, and `b.csv` is then deleted
- **WHEN** a client reads the recent files of the machine scope
- **THEN** the one entry is `a.csv`, and the database still holds the row of `b.csv`
- **WHEN** `b.csv` exists again, and the client reads the recent files again
- **THEN** the entries are `b.csv` and then `a.csv`

#### Scenario: A limit

- **GIVEN** 30 recent files of the machine scope
- **WHEN** a client reads them with `limit=5`, and then with `limit=abc`
- **THEN** the first answer holds the 5 newest files, and the second answer holds the 20 newest files

### Requirement: The server gives the places of the picker sidebar

`GET /api/v1/fs/places?analysisId=` MUST give `{sections}`. Each section is `{id, items}`, in this order: `analysis` (only with `analysisId`), `favorites`, `locations`, `otherAnalyses`, and `drives`. A section with no item MUST stay, with an empty `items`. Each item MUST give `kind`, `label`, and an absolute canonical `path`. The one exception is the `inputs` item, which has no path. The client takes its words from `kind`, and `label` is the data of the place.

The kinds are `workspace`, `inputs`, `run`, `step`, `pin`, `home`, `desktop`, `documents`, `downloads`, `analysis`, and `drive`. The server MUST read the places in queues of fixed width.

#### Scenario: The sections without an analysis

- **WHEN** a client sends `GET /api/v1/fs/places` with no `analysisId`
- **THEN** the sections are `favorites`, `locations`, `otherAnalyses`, and `drives`, in this order

#### Scenario: The sections with an analysis

- **GIVEN** analysis `a1`
- **WHEN** a client sends `GET /api/v1/fs/places?analysisId=a1`
- **THEN** the sections are `analysis`, `favorites`, `locations`, `otherAnalyses`, and `drives`, in this order

#### Scenario: An unknown analysis

- **WHEN** a client sends `GET /api/v1/fs/places?analysisId=nope`, and no analysis has the id `nope`
- **THEN** the server answers 404 `not_found`

### Requirement: The places of an analysis

The `analysis` section MUST give these items, in this order:

- the `workspace` item, when the workspace folder of the analysis exists. Its `label` is the name of the analysis.
- the `sources` item. `count` is the count of the items of the Local files source of the project of the analysis. The server reads the first 200 items, in the order of their entries. `entries` holds a list entry for each of them that exists. Each entry has `isSource` true.
- a `run` item for each of the newest 10 runs, from one ledger read, newest start first, whose folder `runs/<runId>` exists. A `step` item for each folder in the run folder whose name does not start with a dot comes after its run, in name order, at most 50. The `label` is the run id or the folder name.

Before the runtime boot is ready, and after a failed ledger read, the section MUST give no run item, and the route MUST still answer. A failed read of the items or of the workspace folder in the database of the server MUST give 500 `internal_error`.

#### Scenario: A run with its step

- **GIVEN** analysis `a1` whose workspace `<W>` holds `runs/r1/s1`, and the ledger run `r1`
- **WHEN** a client reads the places with `analysisId=a1`, after the runtime boot is ready
- **THEN** the section gives the `workspace` item `<W>`, the `sources` item, the `run` item `<W>/runs/r1`, and the `step` item `<W>/runs/r1/s1`, in this order

#### Scenario: The inputs of the analysis

- **GIVEN** analysis `a1` whose project has the items `/data/a.csv` and `/data/gone.csv`, and `/data/gone.csv` does not exist
- **WHEN** a client reads the places with `analysisId=a1`
- **THEN** the `sources` item has `count` 2 and one entry `/data/a.csv`, with `isSource` true and the `kind` `table`

#### Scenario: The runs before the runtime boot is ready

- **GIVEN** analysis `a1` whose workspace holds `runs/r1/s1`, and a server whose runtime boot is not ready
- **WHEN** a client reads the places with `analysisId=a1`
- **THEN** the server answers 200, and the section gives no `run` item and no `step` item

### Requirement: The places of the machine

The other sections MUST give these items:

- `favorites`: a `pin` item for each of the first 50 pins, in the order of the pins, with its `pinId`. `label` is the label of the pin, or the name of its path. `lost` is true when the server cannot resolve the path, and `path` is then the stored path.
- `locations`: the `home` item, then `desktop`, `documents`, and `downloads` when `Desktop`, `Documents`, or `Downloads` exists as a folder in the home folder. `label` is the name of the folder.
- `otherAnalyses`: an `analysis` item for each of the newest 20 analyses by activity, other than the analysis of `analysisId`. An analysis gives an item only when its workspace folder exists at the cached path of its anchor. `label` is the name of the analysis. The server MUST NOT send a query for each analysis.
- `drives`: a `drive` item for each mounted volume, at most 20, in name order. `label` is the name of the volume entry, or the drive letter on Windows.

#### Scenario: A missing Downloads folder

- **GIVEN** a home folder that holds `Desktop` and `Documents`, and no `Downloads`
- **WHEN** a client reads the places
- **THEN** `locations` gives the items `home`, `desktop`, and `documents`, and no `downloads` item

#### Scenario: A lost pin

- **GIVEN** a pin of the folder `/data/old`, and the folder is then deleted
- **WHEN** a client reads the places
- **THEN** `favorites` gives the pin with `lost` true and the `path` `/data/old`

#### Scenario: The other analyses

- **GIVEN** the analyses `a1` and `a2`, each with a workspace folder
- **WHEN** a client reads the places with `analysisId=a1`
- **THEN** `otherAnalyses` gives one `analysis` item, with the name of `a2` and the path of its workspace folder

#### Scenario: The drives of macOS

- **GIVEN** a macOS machine whose `/Volumes` holds `Macintosh HD`, a link to `/`, and the folder `lab-share`
- **WHEN** a client reads the places
- **THEN** `drives` gives one `drive` item, `/Volumes/lab-share`

### Requirement: The server finds the mounted volumes of each platform

The server MUST find the mounted volumes in these folders:

- macOS: each entry of `/Volumes` whose real path is a folder and is not `/`.
- Linux: each folder in `/media/<user>`, in `/run/media/<user>`, and in `/mnt`, where `<user>` is the OS user that runs the server.
- Windows: the root of each drive letter that exists.

An absent folder of this list gives no item and no error.

#### Scenario: A Linux machine with no mount folder

- **GIVEN** a Linux machine with no `/media/<user>`, no `/run/media/<user>`, and an empty `/mnt`
- **WHEN** a client reads the places
- **THEN** the server answers 200, and `drives` has an empty `items`

### Requirement: An add tells when staging will copy the inputs

`POST /api/v1/analyses/link-probe` takes `{ folder, paths }` for a new analysis, and `POST /api/v1/projects/:projectId/sources/link-probe` takes `{ paths }` for a project. Each MUST apply the source rules first, and MUST answer 400 `validation_error` for a refused path. A request of a probe, of an add, and of a creation MUST name at most 1000 paths, and the probe of a project MUST answer 404 for a project that does not exist. Each MUST answer `{ copyWarning, copyPaths }`: `copyWarning` is a warning when the sources dir cannot link, the path is on another device than the sources dir, or, for the probe of a project, the path is an item of the project whose last pass counted an uncopied file (`project-sources`, "Staging links each file, and copies only a file that cannot be linked"), or `null`. `copyPaths` is the real paths that the warning names, and is empty when it is `null`. A probe MUST read only the `stat` of each path, and MUST open no file of it. A probe changes no source, no item, and no row.

`POST /api/v1/analyses` with paths and `POST /api/v1/projects/:projectId/sources` MUST take an optional `copy`, the consent of the person to a copy (`project-sources`, "A copy needs the consent of the person"): the list of the `copyPaths` of the warning that the person saw. When the probe of the paths of the request warns and `copy` does not name each path that this warning names, each MUST answer 409 `conflict` with the warning in the message and `{ copyWarning, copyPaths }` of this warning in `details`, and MUST make no analysis, no project, no source, and no item. Thus a path that the shown warning did not name gets no consent. Else each MUST add the items to the Local files source of the project, with the consent for the paths that the warning names, and MUST give `copyWarning` in the response when the probe of the added paths warns. The TUI MUST probe before it creates an analysis with paths or adds an item, MUST ask "Continue?" with the warning before the add, and MUST send the `copyPaths` of the probe after "Continue". "Manage Local files" MUST probe the added paths and each kept item whose last pass counted an uncopied file, and no other kept item. A file that needs a copy for a reason that the probe cannot see is not copied: the source view shows the warning after that pass, and the probe of the item warns from then on. The approval request of the `manage_sources` tool MUST show the warning, thus the one approval of the person covers the copy.

#### Scenario: A source on a different volume warns

- **GIVEN** project `p1`, and a path on another volume than the sources dir
- **WHEN** a client sends `POST /api/v1/projects/p1/sources/link-probe` with that path
- **THEN** the server answers 200 with a `copyWarning` that tells the user that staging copies the bytes, and `copyPaths` that names the path

#### Scenario: The tool asks before a copy

- **WHEN** the agent adds an item that staging must copy
- **THEN** the approval request shows the warning, and the source has no new item until the person approves

#### Scenario: An add with a warning and no consent adds nothing

- **GIVEN** project `p1`, and a path on another volume than the sources dir
- **WHEN** a client sends `POST /api/v1/projects/p1/sources` with that path and no `copy`
- **THEN** the server answers 409 `conflict` with the `copyWarning` and the `copyPaths` in `details`, and the project has no new item

#### Scenario: A creation with a warning and no consent makes nothing

- **GIVEN** a path on another volume than the sources dir
- **WHEN** a client sends `POST /api/v1/analyses` with that path and no `copy`
- **THEN** the server answers 409 `conflict` with the `copyWarning` in `details`, and makes no analysis

#### Scenario: An add with the consent stages a copy

- **GIVEN** project `p1`, and a path on another volume than the sources dir
- **WHEN** a client sends `POST /api/v1/projects/p1/sources` with that path, and `copy` that names the path
- **THEN** the server answers 201 with the `copyWarning`, and the next pass copies the files of the item

#### Scenario: A consent that misses a warned path adds nothing

- **GIVEN** project `p1`, and two paths on another volume than the sources dir
- **WHEN** a client sends `POST /api/v1/projects/p1/sources` with the two paths, and `copy` that names only the first path
- **THEN** the server answers 409 `conflict` with the two paths in the `copyPaths` of `details`, and the project has no new item

### Requirement: A thread on the wire carries its attention

Each thread that `GET {A}/threads`, `GET {T}`, and the attention read give MUST carry `attention`: why the thread waits for a person, with the reason `results`, `approval`, or `ask`, the time, and the title. A thread that waits for nobody MUST carry `null`. A list MUST read the attention one time for each analysis, at most 4 reads at one time.

#### Scenario: A thread with a pending approval

- **GIVEN** a thread whose turn waits for the answer of an ask
- **WHEN** a client lists the threads of the analysis
- **THEN** the thread carries the attention `approval` with the title of the ask

### Requirement: GET /api/v1/me gives the identity of the stored sign-in

`GET /api/v1/me` MUST answer with the identity of the stored sign-in: `name`, `email`, `subject`, and `picture` from the claims of the ID token, each only when the claim is present and not empty. `picture` MUST be an `https:` URL. A claim of a different form gives no `picture`, and the other claims stay.

#### Scenario: An ID token with a picture

- **GIVEN** a stored sign-in whose ID token has `"picture": "https://cdn.example/a.png"`
- **WHEN** a client sends `GET /api/v1/me`
- **THEN** the answer has `"picture": "https://cdn.example/a.png"`

#### Scenario: An ID token with no picture

- **GIVEN** a stored sign-in whose ID token has no `picture` claim
- **WHEN** a client sends `GET /api/v1/me`
- **THEN** the answer has no `picture`, and it has the name and the email

#### Scenario: A picture that is not https

- **GIVEN** a stored sign-in whose ID token has `"picture": "javascript:alert(1)"`
- **WHEN** a client sends `GET /api/v1/me`
- **THEN** the answer has no `picture`, and `claimsDecoded` is true

### Requirement: The server serves the Inflexa icon at /favicon.ico

Each server MUST answer `GET /favicon.ico` with the Inflexa icon as a PNG, with `Content-Type: image/png`, with no credential. A page of the origin that links no icon, for example a bundle of Inflexa Pro, thus gets the icon from the request that the browser makes.

#### Scenario: A browser asks for the icon

- **WHEN** a request with no credential asks for `/favicon.ico`
- **THEN** the server answers 200 with `Content-Type: image/png` and a body that starts with the PNG signature

### Requirement: The server restarts into a new process

`POST /api/v1/server/restart` MUST take the body of the shutdown route (`{mode}`), start a successor server process, then stop in that mode, and answer 202 with the accepted stop. The successor MUST start from the stable path of the install: `<prefix>/opt/inflexa/bin/inflexa` for a Homebrew install, and the binary of the process for each other install. The successor MUST wait for the exit of the old process, then bind the same port, write a new discovery file, and boot with the saved settings. The route works in each phase. A restart during a stop MUST start no second successor. A successor that cannot start MUST answer 500 `internal_error`, and the server MUST NOT stop. The successor MUST take over the browser sessions of its predecessor through a 0600 file that holds only the session digests, and the pid and the start token of the predecessor. The predecessor MUST give its pid and its start token on the argv of the successor. The successor MUST delete the file at the read, and take the digests only when the pid and the start token equal those of the argv. A shutdown request or a stop signal during a restart MUST end the successor, and no handover file MUST stay.

#### Scenario: A settings change after ready applies

- **GIVEN** a server in the phase `ready`, and a settings change that `PATCH /api/v1/settings` saved
- **WHEN** a client sends `POST /api/v1/server/restart` with `{"mode": "drain"}`
- **THEN** the server answers 202 and stops, and a new server process with a new `startedAt` answers on the same port and boots with the saved settings

#### Scenario: A browser session survives the restart

- **GIVEN** a server in the phase `ready`, and a browser that signed in with `inflexa gui`
- **WHEN** a client sends `POST /api/v1/server/restart`
- **THEN** the session cookie of the browser gets 200 from `GET /api/v1/server` of the successor, the handover file is gone, and it never held the cookie secret

#### Scenario: A predecessor that exits before the wait

- **GIVEN** a restart whose predecessor writes the handover file and exits before its successor starts to wait
- **WHEN** the successor starts
- **THEN** it takes the digests of the file, and the session cookie of the browser gets 200 from the successor

#### Scenario: A stop cancels the restart

- **GIVEN** a server that restarts in the mode `drain`, and a successor that waits for its exit
- **WHEN** a client sends `POST /api/v1/server/shutdown`, or the process gets SIGTERM
- **THEN** the successor ends, no server answers after the exit, and no handover file stays

#### Scenario: A handover file of a different server

- **GIVEN** a handover file that names a pid or a start token other than those of the predecessor
- **WHEN** the successor starts
- **THEN** it deletes the file and takes no session

#### Scenario: A restart during a stop

- **GIVEN** a server that stops after a `POST /api/v1/server/shutdown`
- **WHEN** a client sends `POST /api/v1/server/restart`
- **THEN** the server answers 202 with the mode of the first stop, and no successor starts

#### Scenario: A Homebrew server

- **GIVEN** a server that runs `<prefix>/Cellar/inflexa/0.29.5/bin/inflexa`
- **WHEN** a client sends `POST /api/v1/server/restart`
- **THEN** the successor runs `<prefix>/opt/inflexa/bin/inflexa`

### Requirement: The sandbox readiness gives the download sizes

`GET /api/v1/sandbox` and `images` of `GET /api/v1/setup` MUST give `downloadBytes` with `image` and `store`: the size of the configured sandbox image from its registry manifest, and the size of the package store from its manifest. The server MUST read a size only for a part that a download must still get: a published image that the engine does not hold, and a store that is not complete. Each other part gives `null`, also a custom image. A size is `null` until it is known, and when the registry does not answer. The read of a size MUST NOT hold the answer: the first read starts it, and a later read gives it. A size that was read stays for the life of the process. A read that gave nothing starts again at most one time each minute. A profile gate MUST NOT read a size.

#### Scenario: The sizes before a download

- **GIVEN** a machine with no sandbox image and no package store
- **WHEN** a client reads the setup status, and again after the registries answer
- **THEN** the first answer gives `null` sizes with no wait, and the later answer gives the size of the image and the size of the package store

#### Scenario: A part on the machine reads no size

- **GIVEN** a machine that holds the sandbox image and a complete package store
- **WHEN** a client reads the setup status
- **THEN** each size is `null`, and the server sends no request to a registry

### Requirement: A client cleans the text of the server that it prints

A client MUST clean these texts of the discovery file and of the server state where it reads the file or the answer: the version, the host, the provider and the model of a `ready` state, and the message and the detail lines of a boot error. The message of a boot error MUST keep its line breaks. Clean text holds no control character, no format character such as a bidi mark, and no line or paragraph separator. Each other character stays, thus a message keeps its em dash. The paths in the messages of a server error, and the path of the install, MUST be written in the escaped form of a local value.

#### Scenario: A discovery file with an escape sequence

- **GIVEN** a discovery file whose `host` and `version` hold `ESC [ 2 J` and `U+202E`
- **WHEN** a client prints the message of a server on a different host
- **THEN** the message holds none of these characters

#### Scenario: A server state with an escape sequence

- **WHEN** the server state gives a `version`, a `connection.model`, or a boot error with a C1 control or a bidi mark
- **THEN** the state that the client reads holds none of these characters, and a boot error keeps its em dash and the breaks between its lines

### Requirement: The server cleans a boot error where it makes it

The server MUST clean the message and each detail line of a boot error where it makes the error, with the rule of the requirement "A client cleans the text of the server that it prints": the message keeps its line breaks. This covers the error of the harness boot, the error of the engine step, the error of the proxy and container gate, and the error of a boot that throws. A boot error can quote the body of an endpoint answer. Thus the 503 body of a route that needs the runtime, the boot error of the server state, and the server log hold clean text.

#### Scenario: A failed boot that quotes an endpoint answer

- **GIVEN** a boot that fails with an error whose text holds `ESC [ 2 J` and `U+202E`, from the probe of the embedder, from the cause of the error, from the output of the engine start command, from the proxy gate, or from a throw
- **WHEN** a client calls a route that needs the runtime, or reads the server state
- **THEN** the 503 body and the boot error of the state hold none of these characters, and the message keeps its em dash and its line breaks

### Requirement: A report thread in the list carries the state of its page

Each thread of `GET {A}/threads` MUST carry `reportPage`. It MUST be `null` for a thread that is not a report. For a report thread it MUST be `{ state: "none" }`, `{ state: "draft", rendered }`, or `{ state: "recorded", versionId, recordedAt }`, with `recordedAt` in ISO 8601. `rendered` is a boolean: it is true when a preview of the session finished the draft, also when the draft changed after that. The route MUST read the states in the read of the page, thus a list of reports costs one request. The other thread routes MUST NOT carry the key.

#### Scenario: The reports of an analysis with their states

- **GIVEN** an analysis with a report with no page, a report with a draft that no preview rendered, a report with a draft that a preview rendered, and a report with a recorded version `v-1`
- **WHEN** a client sends `GET {A}/threads?type=report`
- **THEN** the items carry the states `none`, `draft` with `rendered` false, `draft` with `rendered` true, and `recorded`, and the recorded item carries `versionId` `v-1` and its `recordedAt`

#### Scenario: A conversation in the list

- **WHEN** a client lists the threads of an analysis that holds a conversation
- **THEN** the item of the conversation carries `reportPage` `null`

### Requirement: The server keeps the coordination of the sources that one process needs

The server MUST keep these items, because the harness does not enforce them and a client breaks without them:

- The passes of each source run one at a time, in a queue for each source. An arrival queues and does not drop.
- The pass of a chat open and a message of a person arm the trigger of the pending profile of the source of the project (`project-sources`, "An open of a chat or a message starts a pending profile").
- The oldest pending package add starts the flush after 10 s, also with no client.

After the pass of a chat open that found a staged file, a message of a person, or a refresh, a source with a pending profile MUST arm a 500 ms timer. When the timer fires before the runtime is ready, it MUST arm again, thus the trigger runs at the first fire after the ready edge. When the sandbox gate refuses, or the model connection does not work (`project-sources`, "The profile of a source waits for the model connection"), the timer MUST arm again after 30 s, because no event tells the server that a download ended or that a login came back. The source view MUST give `workPending: true` while the server holds work of the source that the ledger of the harness does not show yet: a timer that waits, or a pass that is queued or runs. While a pass runs, the source view MUST give `state: "staging"` with `{ done, total }`, where `total` is the file count of the last pass or `null` (`project-sources`), and the TUI MUST show it on the line of the source.

The server MUST NOT keep a write queue for each thread, because the harness locks each write of a thread. It MUST NOT write a run outcome into the transcript, because no harness code writes that record.

#### Scenario: Two refreshes queue

- **GIVEN** a pass of source `s1` that runs
- **WHEN** a client asks for a refresh of `s1`
- **THEN** a second pass runs after the first, against the files on disk then

#### Scenario: A trigger waits for the sandbox

- **GIVEN** a source with files, and no sandbox image on the machine
- **WHEN** a pass of the source changes a file, and a person sends a message
- **THEN** no profile starts, the source view gives `workPending: true`, and the trigger asks the gate again after 30 s

### Requirement: Each profile trigger of a source asks the sandbox gate first

Before each trigger of the profile of a source, the server MUST ask why a sandbox of that source cannot start now. The drives are the open of a chat (`GET {A}/chat-context`), a message of a person (`POST {T}/chat`, for the source of the project of the analysis), the refresh of a source (`POST /api/v1/projects/:projectId/sources/:sourceId/refresh`), and the timer that waits for the sandbox after a refusal (`local-server`, "The server keeps the coordination of the sources that one process needs"). The gate MUST give one line for a person with the command that repairs the machine, or nothing:

- A catalog transfer in its `unpacking` phase MUST refuse, and name `inflexa sandbox status`. That phase merges into the store root.
- A live image transfer over an absent image MUST refuse, and name `inflexa sandbox status`. A live catalog transfer over an absent or incomplete store MUST refuse in the same way. Each other live transfer MUST NOT refuse.

A sandbox that starts in the download phase can run during the merge of the catalog. Thus the merge MUST change no entry that a running sandbox reads. The merge MUST only add `store/` directories, and it MUST keep each `store/` directory that exists. The directory name is the hash of the content. An update replaces only the catalog farm and the publisher records, and only a compose reads them. A sandbox reads its own farm, whose links name only `store/` directories.
- A container engine that does not answer MUST refuse with the message of the engine.
- An image that the engine cannot find MUST refuse, and name `inflexa sandbox pull`, or the build of a custom image.
- An absent or incomplete store MUST refuse, and name `inflexa store download`. A declined or canceled catalog transfer gives the reason.
- A recorded failure of the composition of the farm of the source (`source-{sourceId}`) MUST refuse with its reason. The gate of a message and of a refresh clears the record when it reads the machine, thus the next drive composes again. The gate of a chat open and of that timer MUST NOT clear the record, because no person sees its refusal. Thus that trigger waits until a drive of a person names the failure.

The gate MUST NOT count the staged files of the source. A source with no staged file completes its profile as empty (harness H2).

The engine and the filesystem decide usability, and a transfer row gives only the reason of a refusal. A refused refresh MUST give 409 `conflict` with the line. A refused trigger of a message MUST NOT change the answer of the message. A refused trigger MUST keep the pending mark of the source, and the timer MUST wait, per the coordination requirement. The gate guards the trigger only: a pass needs no sandbox (`project-sources`).

The read of the sandbox readiness (`GET {A}/sandbox-readiness`) MUST give a recorded failure of the composition of the farm of the analysis in `farm.failure`. That read MUST NOT clear the record.

#### Scenario: A refresh with no sandbox image

- **GIVEN** a source with files, and no sandbox image in the engine
- **WHEN** a client sends `POST /api/v1/projects/p1/sources/s1/refresh`
- **THEN** the server answers 409 `conflict` with the line that names `inflexa sandbox pull`, and no profile starts

#### Scenario: A chat open during a transfer

- **GIVEN** a live catalog transfer in its `unpacking` phase
- **WHEN** a client sends `GET {A}/chat-context` for an analysis whose project has a source with a pending profile
- **THEN** the open gets its answer, no profile starts during the transfer, and the profile starts after the transfer ends with no message

#### Scenario: A catalog update over a complete store

- **GIVEN** a live catalog transfer in its `download` phase, a sandbox image in the engine, and a complete store
- **WHEN** a client sends `POST /api/v1/projects/p1/sources/s1/refresh`
- **THEN** the gate does not refuse, and the profile of the source starts

#### Scenario: The gate clears the record that it read

- **GIVEN** a recorded failure of the composition of the farm of source `s1`
- **WHEN** a refresh of `s1` asks the gate, and the gate refuses with the failure
- **THEN** the record is cleared, and the next refresh of `s1` composes the farm again

#### Scenario: The timer of a pass leaves the record for a person

- **GIVEN** a recorded failure of the composition of the farm of source `s1`
- **WHEN** the timer of a pass of `s1` asks the gate two times, and then a client refreshes `s1`
- **THEN** each check of the timer refuses with the failure, and the refresh answers 409 `conflict` with the line that names the failure

### Requirement: A delete of an analysis waits for no live work of its project

A delete of an analysis retires its workspace folder, and a sandbox of each analysis of its project can mount that folder as a sibling (`project-view`). The server MUST take the lock of the project (`project-view`, "The project of an analysis is stable while it has work") for the delete, and MUST refuse the delete with 409 `busy` while any analysis of the project has work that can hold that folder, and `details.reasons` MUST name the work:

- `chat_turn`: a chat turn of an analysis of the project runs, or waits in a pause
- `run`: an active run of an analysis of the project has a live workflow
- `run_state_unreadable`: a ledger read failed

An unreadable state MUST read as busy. With no runtime, only a turn can hold the folder. A profile of a source mounts no analysis folder, thus it MUST NOT block the delete.

A rename changes only the name of the analysis and moves no folder (`analysis-service`, "A rename keeps the analysis workspace"). Thus the server MUST NOT refuse a rename for live work.

One query MUST count the live durable work, for one analysis, for the analyses of one project, or for each analysis. The busy gate and the activity of a stop MUST both read it. A workflow is live when its status is `PENDING`, `ENQUEUED`, or `DELAYED`. A run counts when its ledger status is `running`, and a live workflow stands behind it. That workflow is the run, or one of its `<runId>-N` children. A crashed host leaves a `running` row for ever, thus the status of the workflow is the record of liveness. A run with a paused step has a live workflow, thus it counts.

#### Scenario: A delete during a run of a sibling

- **GIVEN** analyses `a1` and `a2` of project `p1`, and a run of `a2` whose workflow is live
- **WHEN** a client deletes `a1`
- **THEN** the server answers 409 `busy` with the reason `run`, and `a1` stays

#### Scenario: A rename during a run

- **GIVEN** an analysis with a run whose workflow is live
- **WHEN** a client renames the analysis
- **THEN** the server renames it, and the workspace folder stays

#### Scenario: A stale run row does not block

- **GIVEN** an analysis with a `running` run row whose workflow is terminal
- **WHEN** a client deletes an analysis of the same project
- **THEN** the server does not give the reason `run`

#### Scenario: A paused run blocks

- **GIVEN** an analysis with a run whose step waits in `paused`
- **WHEN** a client deletes an analysis of the same project
- **THEN** the server answers 409 `busy` with the reason `run`

#### Scenario: A running source profile does not block

- **GIVEN** an idle analysis `a1` of project `p1`, and a source of `p1` whose profile runs
- **WHEN** a client deletes `a1`
- **THEN** the server deletes `a1`

### Requirement: The server raises the activity time of an analysis

The server MUST raise the activity time of an analysis at each activity. These are the activities and their times:

- A write that changes the analysis row: the insert, the rename, and the set of its project. The time is the time of the write.
- A chat turn of the analysis. The time is the open of the turn and the end of the turn.
- An answer of an ask that the gateway applied. The time is the time of the answer.
- A run start and a run end. A subscriber of `prov.run_started` takes the start time of the event. A subscriber of `prov.run_completed` takes the completion time of the event.

A raise MUST keep the later of the stored time and the new time, thus a raise never lowers the time. A run event fires again after a recovery with the same time from the durable clock, thus it changes nothing. A raise MUST NOT change `updated_at`. A raise for an id with no row MUST change nothing, and it is not an error. A raise that fails MUST go to the log, and it MUST NOT fail the action that caused it.

#### Scenario: A rename moves an analysis to the top

- **GIVEN** analyses `a1` and `a2`, where `a2` has the newer activity
- **WHEN** a client renames `a1`
- **THEN** `GET /api/v1/analyses?sort=activity` gives `a1` first

#### Scenario: A recovered run does not move the time

- **GIVEN** an analysis whose activity time is the completion time of its run
- **WHEN** the runtime recovers and fires `prov.run_completed` of that run again
- **THEN** the activity time does not change

#### Scenario: An old event time does not lower the time

- **GIVEN** an analysis whose activity time is later than the start time of a run event
- **WHEN** the subscriber gets that `prov.run_started`
- **THEN** the activity time does not change

### Requirement: The route that gives the project of a folder

`GET /api/v1/projects/of-folder?path=<absolute path>` MUST give the project of the nearest folder at or above the path that holds a marker, the walk of the resolve of the other commands. It MUST answer 400 `validation_error` for a path that is not absolute, 404 `not_found` when no folder at or above the path holds a marker, and 404 `not_found` when that folder has no project. It MUST write nothing: it heals no anchor and makes no project. The commands of the sources use it when they get no `--project`.

#### Scenario: A command in a subfolder of a project folder

- **GIVEN** the folder `/data/trial` with its marker and its project `trial`, and the subfolder `/data/trial/raw` with no marker
- **WHEN** a client sends `GET /api/v1/projects/of-folder?path=/data/trial/raw`
- **THEN** the server answers with the project `trial`

#### Scenario: A folder with no marker

- **WHEN** a client sends `GET /api/v1/projects/of-folder?path=/data/new` for a folder with no marker at or above it
- **THEN** the server answers 404 `not_found`, and makes no project

### Requirement: Canonical conversation route per analysis

`GET /api/v1/analyses/:analysisId/conversation` MUST resolve the canonical live `conversation` thread of the analysis for `"local"` via `ThreadStore.resolveConversationThread(analysisId, "local")`, enrich it with `ThreadActivity`, and return `ThreadSummary`. Before the runtime reaches `ready`, it MUST answer `503 unavailable`.

#### Scenario: Canonical conversation resolves idempotently

- **GIVEN** an analysis with a booted runtime
- **WHEN** a client requests `GET /api/v1/analyses/a1/conversation` twice
- **THEN** both requests return `200` with the same `ThreadSummary` id and live activity

#### Scenario: One record of the start of the conversation

- **GIVEN** an analysis with no conversation
- **WHEN** two clients request the conversation at the same time, or a chat resolves it
- **THEN** only the call that makes the thread records its `create-session` event

### Requirement: Thread routes refuse unknown thread ids and omit multi-session mutations

`POST {T}/chat`, `GET {T}/stream`, `GET {T}/agents`, `DELETE {T}/inbox/:messageId`, and `GET {T}/background` MUST return `404 not_found` when `threadId` does not name a live thread of `analysisId`. Multi-session mutation routes (`PATCH {T}`, `DELETE {T}`, `POST {T}/restore`, `POST {T}/purge`) MUST NOT be mounted.

#### Scenario: Unknown thread id is refused on chat and stream

- **GIVEN** an analysis with a booted runtime and an uncreated UUID `t-new`
- **WHEN** a client sends `POST /api/v1/analyses/a1/threads/t-new/chat` or `GET /api/v1/analyses/a1/threads/t-new/stream`
- **THEN** the server answers `404 not_found` and creates no thread row

#### Scenario: Removed thread mutation routes return 404

- **WHEN** a client sends `PATCH`, `DELETE`, `POST .../restore`, or `POST .../purge` on `/api/v1/analyses/a1/threads/t1`
- **THEN** the server answers `404 not_found`

### Requirement: A page opens a known folder of the machine, a project, or an analysis

`POST /api/v1/open-directory` MUST reveal a known folder of the server machine in the file manager of the OS user, with the reveal of `artifact-open`, which runs nothing. It MUST NOT open a folder with the opener of the OS, because the opener of macOS launches a package folder (a bundle), and a person can name a package folder as a source. A browser page cannot reveal a folder. The server listens on the loopback address only, thus the desktop of the server is the desktop of the page. The endpoint reveals directories only, and it MUST refuse a file. The server MUST apply this rule to the resolved path of every target before the reveal: a resolved path that names nothing on disk MUST give 404 `not_found`, and one that names a file MUST give 409 `conflict`.

The body MUST name the folder by a target, never by a path or a URL that the server opens outside a jail:

- `{ "target": "data_dir" }`: the data folder, the `dataDir` of the settings
- `{ "target": "output_dir", "analysisId": "<id>" }`: the output folder of the analysis that has the id
- `{ "target": "workspace", "analysisId": "<id>", "path": "<relative path>" }`: the folder at `path` inside the workspace of the analysis
- `{ "target": "logs_dir" }`: the log folder of the server
- `{ "target": "package_store" }`: the folder of the packages
- `{ "target": "item", "projectId": "<id>", "itemId": "<id>" }`: the stored path of a folder item of the Local files source of the project, or the parent folder of a file item. An item that the source rules refuse MUST give 409 `conflict`, and an item that is not an item of the source of the project MUST give 404 `not_found`.

The server MUST NOT open a path or a URL that the body names outside these jails. A `workspace` path names a location only inside the workspace of the analysis the page already views. Thus a page cannot make the server open a folder that the viewed analysis does not already name in its workspace.

The server MUST resolve a `workspace` path with the same rule as the `workspace-file` kind of `POST {A}/artifacts/resolve`: the path MUST be relative, with no `..` segment, and the server tests the real path of the target, with each symbolic link resolved, against the real path of the workspace root. A path of `.` names the workspace root itself. A path whose form is not a valid relative path MUST give 400 `validation_error`. A path that resolves outside the workspace, also through a symbolic link, MUST give 404 `not_found`, and the server MUST open nothing. A path that resolves inside the workspace but names nothing on disk MUST give 404 `not_found`. A path that names a file MUST give 409 `conflict`, because the endpoint opens directories only. A `workspace` target whose workspace root cannot be resolved, for example an anchor folder that is gone, MUST give 409 `conflict` with the reason. On Linux, the reveal of a `workspace` or `output_dir` folder opens its pinned folder (`artifact-open`): the step folder at or above it, else the workspace root, thus a folder that an agent swaps for a link after the check cannot move the reveal. On Windows and WSL, the server opens no Explorer view of any target (`artifact-open`), because Explorer fetches the icon that an agent file names, and it answers `{ "opened": false }`, thus the page shows the path.

The server MUST refuse a body that names no known target with 400 `validation_error`, and open nothing. An `output_dir` or `workspace` body with no `analysisId` is such a body. A body that is not JSON gives the `invalid_json` answer of the server's error table. The server MUST match the `analysisId` exactly, the same way for every target that carries one: a name or a slug of an analysis is not the id. When no analysis has the `analysisId`, the server MUST answer 404 `not_found` and open nothing.

The server MUST resolve the output folder as `POST {A}/output-dir` does. It gives an existing folder as it is. It makes an absent folder, which needs a writable anchor folder. A failure MUST give the answer of `POST {A}/output-dir`, and the server MUST open nothing:

- The anchor folder of the analysis cannot be found, or it is not writable for a make: 409 `conflict` with the reason.
- Each other failure, for example a failed make of the folder: 500 `internal_error`.

The server MUST resolve `logs_dir` as it is, because the log of the server is in it while the server runs. An absent `logs_dir` MUST give 404 `not_found`, and a file at that path MUST give 409 `conflict`. The server MUST resolve `package_store` as an existing folder as it is, and MUST make an absent folder before the open. A file where a store folder belongs MUST give 409 `conflict`. A failed make MUST give 500 `internal_error`. In each case the server MUST open nothing.

Each 409 `conflict` answer MUST carry a reason that names the case.

The answer MUST be 200 `{ "opened": boolean }`. `opened` is true when the server started the reveal of the OS. It is false when the server cannot start it, for example on a machine with no opener program. A failed open MUST NOT give an error status.

#### Scenario: A page opens the data folder

- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "data_dir" }`
- **THEN** the server reveals the data folder in the file manager, and answers `{ "opened": true }`

#### Scenario: A page opens an output folder that does not exist yet

- **GIVEN** analysis `a1` in a writable folder, with no output folder
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "output_dir", "analysisId": "a1" }`
- **THEN** the server makes the output folder of `a1`, reveals it, and answers `{ "opened": true }`

#### Scenario: An output folder with no analysis id

- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "output_dir" }`
- **THEN** the server answers 400 `validation_error`, and it opens nothing

#### Scenario: A path in place of a target

- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "/etc" }`
- **THEN** the server answers 400 `validation_error`, and it opens nothing

#### Scenario: An unknown analysis

- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "output_dir", "analysisId": "nope" }`, and no analysis has the id `nope`
- **THEN** the server answers 404 `not_found`, and it opens nothing

#### Scenario: An analysis whose folder is gone

- **GIVEN** analysis `a1` whose anchor folder was deleted
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "output_dir", "analysisId": "a1" }`
- **THEN** the server answers 409 `conflict` with the reason, and it opens nothing

#### Scenario: A machine with no opener

- **GIVEN** a server machine with no opener program
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "data_dir" }`
- **THEN** the server answers 200 with `{ "opened": false }`

#### Scenario: A page opens the folder of a run

- **GIVEN** analysis `a1` whose workspace holds the folder `runs/r1`
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "workspace", "analysisId": "a1", "path": "runs/r1" }`
- **THEN** the server reveals the folder `runs/r1` of the workspace of `a1` in the file manager, and answers `{ "opened": true }`

#### Scenario: A package folder of an agent is revealed, never launched

- **GIVEN** a macOS server, and analysis `a1` whose step wrote the folder `runs/r1/s1/output/x.app` with an executable in it
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "workspace", "analysisId": "a1", "path": "runs/r1/s1/output/x.app" }`
- **THEN** the server runs `open -R` on the folder, and no program of `x.app` starts

#### Scenario: A workspace path with a `..` segment

- **GIVEN** analysis `a1` with a workspace root at `/home/u/ws`
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "workspace", "analysisId": "a1", "path": "../elsewhere" }`
- **THEN** the server answers 400 `validation_error`, and it opens nothing

#### Scenario: A page opens the folder of an item

- **GIVEN** the folder item `i1` at `/data/trial` of the Local files source of project `p1`
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "item", "projectId": "p1", "itemId": "i1" }`
- **THEN** the server reveals `/data/trial` in the file manager

#### Scenario: A package folder of an item is revealed, never launched

- **GIVEN** a macOS server, and the folder item `i2` at `/Users/me/Downloads/Tool.app` of the Local files source of project `p1`
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "item", "projectId": "p1", "itemId": "i2" }`
- **THEN** the server runs `open -R` on the folder, and no program of `Tool.app` starts

#### Scenario: A workspace path that escapes through a symbolic link

- **GIVEN** analysis `a1` whose workspace holds a symbolic link `link` that points to `/etc`
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "workspace", "analysisId": "a1", "path": "link" }`
- **THEN** the server answers 404 `not_found`, and it opens nothing

#### Scenario: A workspace path that names nothing on disk

- **GIVEN** analysis `a1` whose workspace holds no folder `runs/r9`
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "workspace", "analysisId": "a1", "path": "runs/r9" }`
- **THEN** the server answers 404 `not_found`, and it opens nothing

#### Scenario: A workspace path that names a file

- **GIVEN** analysis `a1` whose workspace holds the file `runs/r1/synthesis.json`
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "workspace", "analysisId": "a1", "path": "runs/r1/synthesis.json" }`
- **THEN** the server answers 409 `conflict`, and it opens nothing

#### Scenario: A workspace whose anchor folder is gone

- **GIVEN** analysis `a1` whose anchor folder was deleted
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "workspace", "analysisId": "a1", "path": "runs/r1" }`
- **THEN** the server answers 409 `conflict` with the reason, and it opens nothing

#### Scenario: A page opens the folder of a step output

- **GIVEN** analysis `a1` whose workspace holds the folder `runs/r1/s1/output`
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "workspace", "analysisId": "a1", "path": "runs/r1/s1/output" }`
- **THEN** the server reveals that folder in the file manager, and answers `{ "opened": true }`

#### Scenario: A page opens the log folder

- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "logs_dir" }`
- **THEN** the server reveals the log folder, and answers `{ "opened": true }`

#### Scenario: A log folder that is absent

- **GIVEN** a server whose log folder was removed
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "logs_dir" }`
- **THEN** the server answers 404 `not_found`, and it opens nothing

#### Scenario: A page opens the package store

- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "package_store" }`
- **THEN** the server reveals the package-store folder, and answers `{ "opened": true }`

#### Scenario: A file where a store folder belongs

- **GIVEN** a server whose package-store path holds a file, not a folder
- **WHEN** a page sends `POST /api/v1/open-directory` with `{ "target": "package_store" }`
- **THEN** the server answers 409 `conflict`, and it opens nothing

### Requirement: The server gives the view of a report

`GET {A}/report-sessions/{threadId}/view` MUST answer 200 with `{view, current}`: the report view of the last finished draft, and `current`, which is false when the draft changed after that view. It MUST answer 404 `not_found` for a session with no finished draft, for a thread of a different analysis, and for an id that cannot name a thread. Until the runtime is ready it MUST answer 503 `unavailable`.

#### Scenario: A client reads a report

- **GIVEN** a report session `t1` whose draft a preview finished, and no edit after it
- **WHEN** a client requests `GET {A}/report-sessions/t1/view`
- **THEN** the server answers 200 with the view and `current` true

#### Scenario: No finished draft

- **WHEN** a client requests the view of a session whose draft never finished
- **THEN** the server answers 404 `not_found`

### Requirement: The server gives the recorded version of a report

`GET {A}/report-sessions/{threadId}/recorded` MUST answer 200 with `{view, versionId}`: the report view of the recorded version, and the id of that version. A later draft MUST NOT change the answer. It MUST answer 404 `not_found` for a session with no recorded version, for a thread of a different analysis, and for an id that cannot name a thread. A recorded version that cannot show MUST give 500 `internal_error`, never 404. Until the runtime is ready it MUST answer 503 `unavailable`.

#### Scenario: A client reads the recorded version

- **GIVEN** a report session `t1` with the recorded version `v-1`, and a later draft
- **WHEN** a client requests `GET {A}/report-sessions/t1/recorded`
- **THEN** the server answers 200 with the view of `v-1` and `versionId` `v-1`

#### Scenario: No recorded version

- **GIVEN** a report session with a finished draft and no record
- **WHEN** a client requests its recorded version
- **THEN** the server answers 404 `not_found`

### Requirement: The server exports a report

`POST {A}/report-sessions/{threadId}/export` MUST take `{format, draft?, output?, preview?}`, with the format `html` or `docx`, and write one file. The export MUST write the recorded version of the report. With `draft` true, it MUST write the last finished draft instead. The server MUST answer 200 with `{path, current}`. `current` MUST be false when the agent changed the draft after the view that the file shows, and it MUST be true for a recorded version.

With no `output`, the file MUST be `report.html` or `report.docx` in `report-sessions/{threadId}/` of the workspace, and each export replaces it. `output` MUST be an absolute path on a drive of this machine: a UNC share and a device path MUST be refused. With `preview` true, the file MUST be a new private copy in the previews folder of the server, the same as the copy of an agent document, thus no agent can change what the person opens. A request with `output` and `preview` MUST be refused.

An agent writes in the workspace. Thus each write, also of an `output`, MUST go through one confined write. A write into the workspace MUST refuse a folder link that leaves the workspace, also when the path names the workspace through a link or in a different case. Each write MUST refuse a link at the path of the file, and it MUST change no file outside its folder when a folder becomes a link during the write.

The refusals MUST be: 400 `validation_error` for an unknown format or a refused `output`, 404 `not_found` as for the view and for a session with no recorded version, and 409 `conflict` when the workspace folder is not available. The message for a session with no recorded version MUST name the choice of the draft.

#### Scenario: The HTML file and the Word file land beside the session

- **WHEN** a client exports the recorded report session `t1` as `html` and as `docx`
- **THEN** `report-sessions/t1/report.html` and `report-sessions/t1/report.docx` hold the report, and each answer names its path

#### Scenario: The recorded version and the draft

- **GIVEN** a recorded report whose draft the agent changed and finished again
- **WHEN** a client exports it, and then exports it with `draft` true
- **THEN** the first file shows the recorded version, and the second file shows the draft

#### Scenario: A link in the workspace

- **GIVEN** a symbolic link at `report-sessions/t1/report.html` to a file outside the workspace
- **WHEN** a client exports report session `t1` as `html`
- **THEN** the export fails, and the file outside the workspace does not change

### Requirement: The routes group by domain and keep the Cortex path tail of the local server

The routes MUST be under `/api/v1`, in these groups:

- the server: its state, a new boot, the activity, and the stop
- the machine: the account, the agents and their models, the models of the connection, the settings, and the embedding models
- the setup of the model connection (`/api/v1/setup/connection`): the write of a direct connection, the models of a direct connection that is not saved, the provider sign-in, and the delivery of a pasted callback
- the desktop of the machine (`/api/v1/sandbox` and `/api/v1/open-directory`): the sandbox readiness of the machine, and the folder open
- the projects (with the project of a folder), the anchors (repair, relocate, prune), and the analyses (resolve, list, make)
- the sources of a project (`/api/v1/projects/:projectId/sources`): the list, a page of the items of a source, the add of items, the remove of an item, the refresh of one source, and the link probe
- the attention read (`/api/v1/attention`): the work that waits for the person, over each analysis
- the paused work (`/api/v1/paused-work`): the paused work of each analysis
- one analysis `{A}` (`/api/v1/analyses/:analysisId`): the analysis itself and its output folder
- the conversation of `{A}`: the threads, the chat, the thread stream, the inbox, and the background calls
- the agents, the turns, and the asks of `{A}`: the agent instances of a thread, the turns, the asks, and the view, the recorded version, and the export of a report
- the work of `{A}` (`/api/v1/analyses/:analysisId/work`): the stop of one active work
- the runs of `{A}`: the runs, one run, its stream, its synthesis, its cancel, its retry, its seen mark, the plans, one plan, and its approval
- the open of `{A}`: the chat context, the sandbox readiness, and the farm heal and link
- the records of `{A}`: the usage, the provenance, the artifacts, the evidence, and the timeline
- the package store: the state, the transfers, and the failed flights (retry and delete)
- the browser sign-in (`/api/v1/session`): the nonce and the sign-in link
- the file system (`/api/v1/fs`): the home folder, the list of a folder, the bytes of a file, and the preview of a file or a folder
- the picker of the file system (`/api/v1/fs`): the pins, the recent files, and the places of the sidebar

These routes MUST be in the file system group: each folder list, each read of the bytes of a file, each preview, and each search of the file system. A route of a different group can read the disk for its own work, for example `POST {A}/artifacts/resolve`. No route under `/api/v1/analyses/:analysisId` gives the bytes of a file. No route under `/api/v1/analyses/:analysisId` lists or changes the data that a person names: that data is a source of the project.

The `store` and `sandbox` commands run in their own process, with no server. Thus the server MUST NOT give a route for these operations:

- the inventory of the store
- an add
- a cancel of the catalog transfer
- a reclamation
- the report of `inflexa sandbox status`: the images with their digests, the transfers, and the store summary

The sandbox readiness of the machine (`GET /api/v1/sandbox`) is not that report. A page reads it, and the `sandbox status` command does not use it.

A route that does the same work as a Cortex route MUST keep the path tail of Cortex without the organization segment. Path segments MUST be kebab-case, a run list MUST be `runs`, and one run MUST be `run/:runId`. JSON fields MUST be camelCase, and timestamps MUST be ISO 8601 strings. The server MUST map each harness row to its wire type, and a client MUST never get a harness row type.

A client can call a route with no request body. If such a route can work for longer than 10 s before its response, it MUST lift the idle timeout of the connection for that request. `Bun.serve` closes a silent connection at 10 s only when its request has no body.

#### Scenario: A thread route keeps the Cortex tail

- **WHEN** a client lists the threads of analysis `a1`
- **THEN** the path is `/api/v1/analyses/a1/threads`, the Cortex tail with no organization segment

#### Scenario: The server gives no reclaim route

- **WHEN** a client sends `POST /api/v1/store/reclaim`
- **THEN** the server answers 404 `not_found`

#### Scenario: The server gives no file route of an analysis

- **WHEN** a client sends `GET /api/v1/analyses/a1/files?path=runs/R/A/figures/volcano.png`
- **THEN** the server answers 404 `not_found`, because no route has the path

#### Scenario: The picker routes are in the file system group

- **WHEN** a client reads the pins, the recent files, or the places of the picker
- **THEN** the paths are `/api/v1/fs/pins`, `/api/v1/fs/recents`, and `/api/v1/fs/places`

#### Scenario: The model connection routes are under the setup path

- **WHEN** a client writes a direct connection, lists the models of a direct connection, starts a provider sign-in, or delivers a pasted callback
- **THEN** the paths are `PUT /api/v1/setup/connection`, `POST /api/v1/setup/connection/models`, `POST /api/v1/setup/connection/sign-in`, and `POST /api/v1/setup/connection/sign-in/callback`

#### Scenario: The server gives no input route of an analysis

- **WHEN** a client sends `GET /api/v1/analyses/a1/inputs`
- **THEN** the server answers 404 `not_found`, because no route has the path

### Requirement: The server answers only a request to its own loopback address

The host name in the `Host` header of each request MUST be `127.0.0.1`, `localhost`, or `[::1]`, with any port or with no port. Otherwise the server MUST answer 403 `forbidden`. An `Origin` header MUST be `http://` with one of the three names and any port, or absent. The check MUST run on each path, before the credential check. A web page whose host name points at 127.0.0.1 still sends its own host name, and a page cannot change the two headers. Thus the check stops a DNS rebind. The protection depends on the host name, not on the port. An SSH port-forward gives the browser a different local port, and the server MUST accept that port.

A request with the `Origin` header `null` MUST get 403 `forbidden`, because no page of the server has an opaque origin.

A request that no socket carried, an `app.request()` call of a test, MUST pass the check.

#### Scenario: A rebound host name

- **WHEN** a request to the server sends the `Host` header `evil.example:8436`
- **THEN** the server answers 403 `forbidden`, and no route runs

#### Scenario: A port-forward to a different local port

- **GIVEN** the person runs `ssh -L 9000:127.0.0.1:28431` to the machine of the server
- **WHEN** the browser sends the `Host` header `localhost:9000` and the `Origin` header `http://localhost:9000`
- **THEN** the check passes

#### Scenario: A page of a different origin

- **WHEN** a request sends the correct `Host` header and the `Origin` header `http://evil.example`
- **THEN** the server answers 403 `forbidden`

#### Scenario: A sandboxed page calls the API

- **WHEN** a request to `/api/v1/projects` sends the correct `Host` header and `Origin: null`
- **THEN** the server answers 403 `forbidden`

### Requirement: A detached start that fails gives the reason of its child

When the child of `inflexa server start` stops before it answers, the command MUST print what that child wrote to the server log as the reason, at most its last 4 KiB, with the path of the log. When the child wrote nothing, the command MUST give the exit code. An `instance` command, and the start of a server from the TUI, MUST show the same reason.

#### Scenario: A command meets a database of a newer CLI

- **GIVEN** a database above the newest migration, and no running server
- **WHEN** the person runs `inflexa project ls`
- **THEN** the command exits with status 1, its stderr names the two versions and `inflexa upgrade` with no stack trace, no server runs, and the bytes of the database do not change

### Requirement: The server gives the evidence of an analysis

`GET {A}/evidence` MUST give the `evidence` view of the memory of the runtime for the analysis. `GET {A}/evidence/catching-up` MUST give its `catching-up` view. The optional query value `since` is an ISO 8601 date-time with an offset, and the view counts the entries after it. A `since` that is not such a time MUST get 400 `validation_error`. The bodies MUST be the views of the harness, with no change. The two routes need the runtime, thus they MUST answer 503 `unavailable` before the phase is `ready`.

#### Scenario: The evidence view

- **GIVEN** an analysis with a goal, an open question, and a confirmed finding
- **WHEN** a client reads `GET {A}/evidence`
- **THEN** the body holds the goal chain, the question, and the finding

#### Scenario: The digest counts the entries after a time

- **WHEN** a client reads `GET {A}/evidence/catching-up?since=2026-12-20T10:00:00Z`
- **THEN** `newEntriesSince` counts only the entries after that time, and `goalChain` is the goal of the analysis

#### Scenario: A time that is not a time

- **WHEN** a client reads the digest with `since=yesterday`
- **THEN** the server answers 400 `validation_error`

### Requirement: The server gives the timeline of an analysis

`GET {A}/timeline` MUST give one page of the timeline of the harness, `{ events, nextCursor }`. The query values are:

- `kinds`: a comma-separated list of event kinds. An absent value selects each kind. An empty or unknown member MUST get 400 `validation_error`.
- `limit`: the count of events, 50 by default. A value above 100 gives 100, and a value that is not a positive integer gives the default.
- `cursor`: the `nextCursor` of the page before. A cursor that the harness refuses MUST get 400 `validation_error`.

The route needs the runtime, thus it MUST answer 503 `unavailable` before the phase is `ready`.

#### Scenario: Two pages

- **GIVEN** an analysis with three events
- **WHEN** a client reads with `limit=2`, and then with the cursor of that page
- **THEN** the first page has two events and a cursor, and the second page has the last event and the cursor `null`

#### Scenario: An unknown kind

- **WHEN** a client reads with `kinds=runResumed`
- **THEN** the server answers 400 `validation_error`

#### Scenario: A bad cursor

- **WHEN** a client reads with `cursor=not-a-cursor`
- **THEN** the server answers 400 `validation_error`

#### Scenario: A request with no kinds gives the new kinds

- **GIVEN** an analysis with an approved plan, a run that paused, and a file that a chat wrote
- **WHEN** a client reads with no `kinds`
- **THEN** the page holds `planApproved`, `runPaused`, and `fileWritten`

### Requirement: The server retries a run

`POST {A}/run/:runId/retry` MUST retry the run through the retry of the harness runtime, with the body `{ attemptId, threadId? }`. `attemptId` is a UUID that the client makes, and it becomes the id of the new run. The server gives the local identity and the local auth. The route MUST NOT call a model. The lock of the project MUST hold while the retry starts the run.

With no `threadId`, the new run MUST report to the current conversation of the analysis, also when the source run belongs to an older conversation. An older conversation as the `threadId` MUST answer 404 `not_found`.

A success MUST answer 201 with `{ runId, retriedFromRunId, planId }`, and it MUST note the activity of the analysis, also for the same request again. The same request again MUST give the same run, with the same 201 body. While the server stops, the route MUST answer 503 `draining`.

A refusal MUST answer as follows:

- 400 `validation_error` for an `attemptId` that is not a UUID, or a `threadId` that the harness refuses as an id
- 404 `not_found` for an unknown run, a run of a different analysis, or an unknown thread
- 409 `conflict` with `details.reason` `run_not_failed` and `details.status`, for a run that did not fail
- 409 `conflict` with `details.reason` `run_has_no_plan` or `retry_attempt_conflict`
- 409 `conflict` with `details.reason` `plan_already_running` and `details.activeRunId`
- the answer of the approval of a plan, for each refusal of the launch

#### Scenario: A failed run starts again

- **GIVEN** a failed run `r1` of plan `pln-0000000a`
- **WHEN** a client sends `POST {A}/run/r1/retry` with a new `attemptId`
- **THEN** the server answers 201 with `runId` equal to the `attemptId`, `retriedFromRunId` `r1`, and the plan id

#### Scenario: A retry of a run of an older conversation

- **GIVEN** a failed run `r1` of an older conversation of the analysis
- **WHEN** a client retries `r1` with no `threadId`
- **THEN** the new run reports to the current conversation, and that conversation stays the current one

#### Scenario: A completed run is not retried

- **WHEN** a client retries a completed run
- **THEN** the server answers 409 `conflict` with `details.reason` `run_not_failed` and `details.status` `completed`

#### Scenario: The plan runs already

- **GIVEN** a failed run `r1`, and an active run `r2` of the same plan
- **WHEN** a client retries `r1`
- **THEN** the server answers 409 `conflict` with `details.reason` `plan_already_running` and `details.activeRunId` `r2`

#### Scenario: A stop refuses a retry

- **GIVEN** a server that stops
- **WHEN** a client retries a run
- **THEN** the server answers 503 `draining`, and no run starts

### Requirement: The server gives the provenance document of an analysis

`GET {A}/provenance/document` MUST give `{ provJson, chainHash, signature }`. `provJson` MUST be the exact stored text, because the chain hash covers it. `chainHash` and `signature` MUST be empty for a document that is not signed. The route MUST flush the recorder first, thus the document holds the appends of this process. It MUST answer 404 `not_found` when the analysis has no record. It MUST need no runtime.

#### Scenario: The signed document

- **GIVEN** an analysis with an event that the recorder did not store yet
- **WHEN** a client reads `GET {A}/provenance/document`
- **THEN** the document holds the event, and its chain hash and its signature are those of the stored row

#### Scenario: A document with no signature

- **WHEN** a client reads the document of an analysis whose row has no chain hash and no signature
- **THEN** the body has the document, an empty `chainHash`, and an empty `signature`

#### Scenario: No record yet

- **WHEN** a client reads the document of an analysis with no provenance
- **THEN** the server answers 404 `not_found`

### Requirement: A client cleans each answer of the server

A client MUST clean each text and each property name of a JSON answer and of a stream frame of the server, before a screen or a command reads it. Clean text holds no control character, except the line break and the tab, and no bidi control character. A carriage return, alone or before a line break, a line separator, and a paragraph separator MUST each become one line break. Each other character MUST stay. The server MUST NOT change what it stores.

#### Scenario: The title of a plan holds an escape sequence

- **GIVEN** a run whose plan title holds `ESC ] 0 ; x BEL`
- **WHEN** a client reads the run
- **THEN** the title that the client reads is `]0;x`, with no control character

#### Scenario: A stream frame holds an escape sequence

- **WHEN** a frame of a chat turn or of a run holds a text with `ESC [ 31 m`, a C1 control, and a progress line `10% CR 20%`
- **THEN** the frame that the client reads holds none of these characters, and `10%` and `20%` are on two lines

#### Scenario: A bidi override and a line separator

- **WHEN** an answer holds a path with `U+202E` and a text with `U+2028`
- **THEN** the client reads the path with no `U+202E`, and the text with a line break in place of `U+2028`

#### Scenario: Text with more than one line and with joiners

- **WHEN** an answer holds a text with line breaks, tabs, a zero-width joiner, and an em dash
- **THEN** the client reads the text with no change

### Requirement: Clean property names stay different

When two property names of one object become equal, the client MUST give the error of a body that is not the expected JSON.

#### Scenario: Two property names that differ only in a control character

- **WHEN** an object of an answer has the names `a` and `a BEL`
- **THEN** the client gives the error of a body that is not the expected JSON, and drops no value

### Requirement: The server gives a model of AlphaFold DB

`GET /api/v1/structures/alphafold/:name` MUST give the model file `name` of AlphaFold DB, for example `AF-P38398-F1-model_v6.pdb`. The page of the licensed app connects to its own server only, thus the server fetches the model for the page.

- The server MUST send the request to `https://alphafold.ebi.ac.uk/files/<name>` only, and it MUST NOT accept a redirect.
- The server MUST admit only a name that the grammar of structure sources of the harness admits, with at most 64 characters. For each other name, it MUST send no request.
- The request MUST carry no credential, no cookie, and no header of the client.
- The server MUST stop the read of a model of more than 16 MiB, counted after the decompression. It MUST end the request after 30 s, and when the client closes the connection.
- The server MUST read at most 4 models at one time. A further request waits, and its wait counts in the 30 s. At most 64 requests wait.
- The response MUST have the `Content-Type` of the structure format, `X-Content-Type-Options: nosniff`, and `Cache-Control: no-store`.

The route needs no runtime and no analysis.

#### Scenario: A model

- **WHEN** a client requests `/api/v1/structures/alphafold/AF-P38398-F1-model_v6.pdb`, and AlphaFold DB has this file
- **THEN** the response is 200 with the text of the file and `Content-Type: text/x-pdb; charset=utf-8`

#### Scenario: A name that is no model file

- **WHEN** the name is a URL, a path, a file of a different kind, or longer than 64 characters
- **THEN** the response is 400 `validation_error`, and the server sends no request

#### Scenario: A version that AlphaFold DB does not have

- **WHEN** AlphaFold DB answers with 404
- **THEN** the response is 404 `not_found`

#### Scenario: A model that is too large

- **WHEN** the model has more than 16 MiB
- **THEN** the response is 413 `body_too_large`, and the server cancels the rest of the read

#### Scenario: AlphaFold DB does not give the model

- **WHEN** AlphaFold DB answers with a different error status or a redirect, or the connection fails, or 30 s pass
- **THEN** the response is 503 `unavailable`

#### Scenario: Many models at one time

- **WHEN** a page requests more than 4 models at one time
- **THEN** the server reads 4 of them, and each other request waits for a place

#### Scenario: Too many requests wait

- **WHEN** 64 requests wait for a place, and one more request comes
- **THEN** the response is 503 `unavailable`, and the server sends no request for it

### Requirement: The verdict on the provenance names its document

`GET {A}/provenance/verify` MUST give the verdict on the stored document of the analysis, and `chainHash`. The value MUST be the `chainHash` that `GET {A}/provenance/document` gives for the document that the server checked, from the same read as the check. It MUST be in the answer for each status when the analysis has a document. Without a document, the answer MUST NOT have it.

#### Scenario: The verdict names its document

- **GIVEN** a stored document that the recorder replaces with a newer one
- **WHEN** a client reads the verdict and the document before and after the change
- **THEN** each verdict has the chain hash of the document of its time, also when the status is `tampered` or `no-key`

#### Scenario: The document has no signature

- **WHEN** a client reads the verdict on a document that is not signed
- **THEN** the status is `unsigned`, and `chainHash` is empty

#### Scenario: No document

- **WHEN** a client reads the verdict of an analysis with no provenance, with a good key or a damaged key
- **THEN** the answer has no `chainHash`

### Requirement: A read of a route has a time limit

The server MUST give each Postgres read of a route a time limit of 30 s. A read that passes the limit MUST fail as each other failed read of that route, and the log MUST name the read. This includes a read that a route makes before a write, and each read of the event stream of a run, but not the length of that stream. The limit MUST NOT apply to a write, to a chat turn, or to a workflow.

#### Scenario: A read passes the limit

- **GIVEN** a list of runs whose read does not end
- **WHEN** a client asks for the list
- **THEN** the answer is `internal_error` after the limit, and the connection is free for the next request

#### Scenario: A write has no limit

- **WHEN** a client deletes an analysis
- **THEN** the write uses the handle with no time limit

### Requirement: A run gives the messages of persons to it

The run of `GET {A}/run/:runId` MUST carry `personMessages`, one entry `{ messageId, userId, at }` for each message of a person that reached the run agent, in the order of `at`, at most the newest 500. `at` is an ISO 8601 time. The entry MUST NOT carry the text of the message. A run with no such message MUST give an empty list. When the read of the messages fails, the route MUST answer `internal_error`.

#### Scenario: A person guided the run

- **GIVEN** a run that got one message of a person at 14:05
- **WHEN** a client reads `GET {A}/run/:runId`
- **THEN** `personMessages` holds one entry with the id of the message, the id of the person, and the time
- **AND** the body holds no text of the message

#### Scenario: The read of the messages fails

- **WHEN** the run and its steps read, and the read of the messages of persons fails
- **THEN** the route answers 500 `internal_error`

### Requirement: The server keeps the state of the workbench of an analysis

`GET {A}/workbench` MUST give the kept state of the workbench of the local user, `{ revision, format, state }`. With no kept state, it MUST give `{ revision: 0, format: null, state: null }`. `PUT {A}/workbench` MUST take `{ revision, format, state }`, store it, and answer 200 with `{ revision }`, 1 greater than before. The server MUST NOT read or change what `state` holds, and a write MUST NOT change the activity time of the analysis.

#### Scenario: A first write and a read

- **GIVEN** an analysis with no kept state
- **WHEN** a client reads, writes with `revision` 0, and reads again
- **THEN** the first read gives revision 0 with no state, the write gives revision 1, and the second read gives the written `format` and `state`

#### Scenario: A deleted analysis

- **GIVEN** an analysis with a kept state
- **WHEN** a person deletes the analysis
- **THEN** its kept state is deleted too, and a write that waits for the delete gets 404 `not_found` and stores nothing

#### Scenario: A write is no activity

- **WHEN** a client writes the state of the workbench
- **THEN** the activity time of the analysis stays the same

#### Scenario: The runtime is not ready

- **WHEN** a client reads or writes before the phase is `ready`
- **THEN** the server answers 503 `unavailable`

### Requirement: A refused write of the workbench stores nothing

`PUT {A}/workbench` MUST store nothing and answer as follows:

- 409 `stale_revision` when `revision` is not the one of the kept state, or not 0 when no state is kept. The body also has `revision`, the current one, 0 when no state is kept.
- 413 `body_too_large` for a `state` above the limit of the harness.
- 400 `validation_error` for a `state` that is not an object, a `state` with more levels than the limit of the harness, a `revision` that is not a whole number from 0 to 2147483647, or a `format` that is not a whole number of 32 bits.

#### Scenario: A stale window

- **GIVEN** two clients that read revision 1
- **WHEN** both write with `revision` 1
- **THEN** one write gives revision 2, the other one gets 409 `stale_revision` with `revision` 2, and the state of the first write stays

#### Scenario: A state that is too large

- **WHEN** a client writes a `state` above the limit of the harness
- **THEN** the server answers 413 `body_too_large`, and the kept state does not change

#### Scenario: A state that is no object

- **WHEN** a client writes a `state` that is a list, a text, or null
- **THEN** the server answers 400 `validation_error`

#### Scenario: A state that is too deep

- **WHEN** a client writes a `state` with more levels than the limit of the harness
- **THEN** the server answers 400 `validation_error`, and the kept state does not change

### Requirement: The server gives what Inflexa knows about the person

`GET /api/v1/about-me` MUST give one page of the `about-me` view of the memory for the local person, `{ preferences, nextCursor }`, the newest first. Each preference MUST have only `id`, `text`, `source` (`stated` or `observed`), and `at`.

#### Scenario: A person with preferences

- **GIVEN** a preference that the person stated in a chat, and one that Inflexa observed
- **WHEN** a client reads `GET /api/v1/about-me`
- **THEN** the body holds each one with its four fields, and nothing names the chat

#### Scenario: Nothing learned

- **WHEN** Inflexa knows nothing about the person
- **THEN** the answer is `{ "preferences": [], "nextCursor": null }`

### Requirement: What Inflexa knows about the person comes in pages

`GET /api/v1/about-me` MUST take these query values:

- `limit`: the count of preferences, 50 by default. A value above 200 gives 200, and a value that is not a positive integer gives the default.
- `cursor`: the `nextCursor` of the page before. A cursor that the harness refuses MUST get 400 `validation_error`.

The route needs the runtime, thus it MUST answer 503 `unavailable` before the phase is `ready`.

#### Scenario: The next page

- **GIVEN** more preferences than `limit`
- **WHEN** a client sends `nextCursor` as `cursor`
- **THEN** the answer gives the preferences after the first page

#### Scenario: A bad cursor

- **WHEN** a client reads with `cursor=not-a-cursor`
- **THEN** the server answers 400 `validation_error`

#### Scenario: The runtime is not ready

- **WHEN** a client reads before the phase is `ready`
- **THEN** the server answers 503 `unavailable`

### Requirement: The server lists the pins of a project

`GET /api/v1/projects/:projectId/evidence-pins` takes the id or the name of a project. It MUST answer 200 with `{ pins }`: each pin of each analysis that is in the project now, the newest first, with no pages. Each pin MUST have only `id`, `analysisId`, `kind`, `evidenceId`, and `pinnedAt`, an ISO 8601 time. The route MUST NOT need the runtime. An unknown project MUST get 404 `not_found`, from this route and from each other route of the pins.

#### Scenario: Pins of two analyses

- **GIVEN** a project with a pinned finding of one analysis, and a later pinned file of another analysis
- **WHEN** a client lists the pins
- **THEN** `pins` holds the file first, then the finding

#### Scenario: An analysis moves

- **GIVEN** an analysis with a pin
- **WHEN** a person moves the analysis to another project
- **THEN** the list of the new project has the pin, and the list of the old project does not

#### Scenario: An analysis is deleted

- **WHEN** a person deletes an analysis with a pin
- **THEN** the list does not have the pin

### Requirement: A person pins a finding or a file for a project

`POST /api/v1/projects/:projectId/evidence-pins` MUST take `{ analysisId, kind, evidenceId }`. The `kind` says what `evidenceId` is:

- `finding`: the id of a finding of the analysis, 1 to 128 characters with no control character.
- `file`: the path of a file relative to the workspace folder of the analysis, by the path rule of the artifact list (`isItemPath` of the harness).

The server MUST answer 400 `validation_error` for another `kind`, or for an `evidenceId` that its kind does not permit.

#### Scenario: A path that is not canonical

- **WHEN** a client pins the file `../a.png`, `/a.png`, `runs//a.png`, `./a.png`, `runs/`, or `runs\..\a.png`
- **THEN** the server answers 400 `validation_error`

### Requirement: One finding or file has one pin

`POST /api/v1/projects/:projectId/evidence-pins` MUST answer:

- 201 with the new pin.
- 200 with the pin that exists. It keeps its first time, also in a project at the limit.
- 404 `not_found` for an analysis that is not one of the project.
- 409 `conflict` with `details.reason` `pin_limit_reached` for a new pin in a project with 200 pins or more, also when two requests come at the same time.

The server MUST NOT make sure that the finding or the file exists.

#### Scenario: A second pin of the same file

- **WHEN** a client pins `{ kind: "file", evidenceId: "runs/1/volcano.png" }` two times
- **THEN** the first answer is 201, and the second one is 200 with the same pin

#### Scenario: An analysis of another project

- **WHEN** a client pins a finding of an analysis of another project, also one that has a pin
- **THEN** the server answers 404 `not_found`

#### Scenario: A full project

- **GIVEN** a project with 200 pins
- **WHEN** a client pins another finding
- **THEN** the server answers 409 `conflict` with `details.reason` `pin_limit_reached`, and stores nothing

### Requirement: A person removes a pin

`DELETE /api/v1/projects/:projectId/evidence-pins/:pinId` MUST remove the pin and answer 204, also for a pin that is gone. It MUST NOT remove a pin of another project.

#### Scenario: A pin of another project

- **WHEN** a client removes a pin of project Q under project P
- **THEN** the server answers 204, and the pin of Q stays

### Requirement: inflexa server start runs the server in the background

`inflexa server start` MUST start the server as a detached child in a session of its own. The child MUST use the home folder as its working folder, and its stdout and stderr MUST go to the end of the server log. The command MUST return when the server answers, or fail with the reason and the path of the log. When a server already answers, it MUST start no second server and say which server runs. The CLI MUST have no command that runs the server in the foreground of a terminal.

The server MUST write each step of its boot as plain lines: one line at the start of the step, and one line for its outcome. A spinner frame in the log would be one more line for each frame.

#### Scenario: The background server outlives its terminal

- **WHEN** the person runs `inflexa server start` and then closes the terminal
- **THEN** the server keeps running, and its output goes to the server log

#### Scenario: A start finds a running server

- **GIVEN** a server that answers
- **WHEN** the person runs `inflexa server start`
- **THEN** the command starts no server, and it prints the pid and the port of the running server

#### Scenario: The boot writes plain lines

- **WHEN** the server verifies the provider login during its boot
- **THEN** the server log gets one line for the start of the check and one line for its outcome, and no spinner frame

### Requirement: The server log rotates at 10 MiB

The server log is `<default data root>/logs/server.log`, or `server.dev.log` for a dev build. The server MUST measure its log each minute. At 10 MiB, it MUST copy the log to one old file, `<log>.1`, and then truncate the log. A rename is not permitted, because the server keeps the descriptor that it got at its start. `inflexa server start` MUST also do this step before it starts the child.

#### Scenario: A large log rotates

- **GIVEN** a server log of 10 MiB
- **WHEN** the server measures its log
- **THEN** `<log>.1` holds the old lines, and the log is empty

### Requirement: A run summary tells what a retry keeps

Each run of `GET {A}/runs` and the run of `GET {A}/run/:runId` MUST carry `retryKeepsSteps`: the count of the plan steps that a retry of the run reuses, or `null` when no retry accepts the run. The synthesis MUST NOT count. The runs of one page MUST get the field from one grouped read of the harness. A failed read MUST NOT fail the response. Then the field MUST be absent, and the failure MUST go to the log.

#### Scenario: The kept steps of a page of runs

- **GIVEN** a failed run `r1` with two completed plan steps, a failed run `r2` with none, and a completed run `r3`
- **WHEN** a client lists the runs of the analysis
- **THEN** `retryKeepsSteps` is 2 for `r1`, 0 for `r2`, and `null` for `r3`
- **AND** the server sends one read of the kept steps for the page

#### Scenario: The kept steps of one run

- **WHEN** a client reads the detail of `r1`
- **THEN** `retryKeepsSteps` is 2

#### Scenario: A failed read of the kept steps

- **GIVEN** a read of the kept steps that fails
- **WHEN** a client lists the runs or reads one run
- **THEN** the server answers 200, and no run has `retryKeepsSteps`

### Requirement: The server lists the named regions of a file

`GET /api/v1/projects/:projectId/files/regions?path=` MUST answer 200 with `{ regions }`: the regions of that file in that project, the oldest first, with no pages. Each region MUST have the form of `@inflexa-ai/harness/contracts/file-regions`, with `author` `null`. An absent or empty `path` MUST get 400 `validation_error`.

#### Scenario: Two regions of a file

- **GIVEN** a file with a region, and a later region
- **WHEN** a client lists the regions of the file
- **THEN** `regions` holds the first region, then the later one, and no region of another file

### Requirement: A person adds a named region

`POST /api/v1/projects/:projectId/files/regions` MUST answer 201 with the region, and 400 `validation_error` for a body that the contract refuses. For a file with 200 regions in the project, it MUST answer 409 `conflict` with `details.reason` `region_limit_reached`. When the regions of a file hold too many names and outlines together, it MUST answer 409 `conflict` with `details.reason` `region_size_limit_reached`.

#### Scenario: A full file

- **GIVEN** a file with 200 regions
- **WHEN** a client adds one more
- **THEN** the server answers 409 `conflict` with the reason `region_limit_reached`

#### Scenario: The regions of a file are too large

- **GIVEN** a file whose regions are at the limit of their size
- **WHEN** a client adds a region, or gives one a larger place
- **THEN** the server answers 409 `conflict` with the reason `region_size_limit_reached`, and each region stays

### Requirement: A person changes or deletes a named region

`PATCH /api/v1/projects/:projectId/files/regions/:regionId` MUST take `updatedAt`, and `name`, `place` with `versionTag`, or both, and answer 200 with the region, and 404 `not_found` for a region that is gone. `updatedAt` is the text of the region that the client read. When the region has another one now, the server MUST write nothing and answer 409 `stale_revision` with the current region in `region`. A body with no correct `updatedAt` MUST get 400 `validation_error` with the message `Reload the page`. A body with neither, a `place` without `versionTag`, a `versionTag` without `place`, a `place` that the contract refuses, and a `place` of another kind MUST get 400 `validation_error`. A size over the limit MUST get 409 `region_size_limit_reached`. A rename MUST keep the version tag, and each change MUST keep the author. `DELETE` MUST answer 204, also for a region that is gone. To each route, a region of another project is gone.

#### Scenario: Two windows with one region

- **GIVEN** a region that two windows opened, and a new name that the first one saved
- **WHEN** the second window saves its own name
- **THEN** the server answers 409 `stale_revision` with the region of the first one, and the region stays

#### Scenario: A page from before the update of the server

- **WHEN** a client changes a region and sends no `updatedAt`
- **THEN** the server answers 400 `validation_error` with the message `Reload the page`, and the region stays

#### Scenario: A new place on a new version of the file

- **WHEN** a client gives a region a new `place` with the `versionTag` of the file
- **THEN** the region holds the new place and that version, and it keeps its name and its author

#### Scenario: A region of another project

- **WHEN** a client lists, renames, or deletes a region of project Q under project P
- **THEN** the list is empty, the rename gets 404, the delete gets 204, and the region of Q does not change

### Requirement: The delete of a project removes its regions

When a person deletes a project, the server MUST delete the regions of its files. When Postgres is down at the delete, the server MUST delete them at the next start that is ready, or at the next delete. It MUST NOT delete the regions of a project for another reason, also not when SQLite does not hold the project.

#### Scenario: A deleted project

- **WHEN** a person deletes a project whose files have regions
- **THEN** no region of that project stays

#### Scenario: A delete while Postgres is down

- **GIVEN** a project with regions, and a runtime that is not ready
- **WHEN** a person deletes the project, and the runtime becomes ready
- **THEN** no region of that project stays

#### Scenario: An older copy of the SQLite file

- **WHEN** a person restores a copy of the SQLite file from before a project
- **THEN** the regions of that project stay

#### Scenario: A delete that is refused

- **WHEN** a person deletes a project that holds an analysis
- **THEN** the server answers 409 `conflict`, and each region stays

### Requirement: The region routes need the runtime and a project

Each route of the regions takes the id or the name of a project. An unknown project MUST get 404 `not_found`. While the runtime is not ready, each route MUST answer 503 `unavailable`.

#### Scenario: An unknown project

- **WHEN** a client lists the regions of a file in a project that does not exist
- **THEN** the server answers 404 `not_found`

### Requirement: The path of a person names the file of a region

`path` is the absolute path that the server gave to the client. The server MUST map a path at or below a live item of the source of the project to the entry of that item, and a path in the workspace of an analysis of the project to that analysis. A path whose file has no region, or is not on the disk and has no key, gives an empty list. For each other path, the list MUST be empty, and `POST` MUST answer 409 `conflict` with `details.reason` `not_in_project`.

#### Scenario: The person and the agent name one file

- **GIVEN** a region that a client added with the path of a file in a source folder
- **WHEN** an agent reads the regions of the staged entry of that file
- **THEN** it gets that region

#### Scenario: A file that is gone

- **WHEN** a client lists the regions of a file that is no longer on the disk
- **THEN** the server answers 200

#### Scenario: A new region on a file that is gone

- **WHEN** a client adds a region to a path of the project with no file
- **THEN** the server answers 404 `not_found`

#### Scenario: A file outside the project

- **WHEN** a client adds a region to a file that is in no source and in no analysis of the project
- **THEN** the server answers 409 with the reason `not_in_project`

### Requirement: The server proves itself before it gets a request

`GET /api/v1/server/proof?nonce=<64 hex characters>` MUST answer with an HMAC-SHA256 over the port of the server and the nonce, with the token of the discovery file as the key. It MUST need no credential, and no answer MUST hold the token. A different nonce form MUST get 400 `validation_error`.

Before each request, a client MUST send a new random nonce to this route, and it MUST compare the answer in constant time. Without a correct proof, the client MUST send nothing else, and `inflexa gui` MUST open no page and print no link. The proof and each request MUST go to the loopback address with no proxy of the environment. The message MUST say to run `inflexa server stop` and to start the server again.

#### Scenario: A program that is not the server holds the port

- **GIVEN** a discovery file whose port a different program holds
- **WHEN** a client looks for the server, sends a chat, or runs `inflexa gui`
- **THEN** the program gets no token and no body, no page opens, and the client gives the message

#### Scenario: An old proof

- **WHEN** a listener answers with the proof of an earlier nonce, or with the proof of a server on a different port
- **THEN** the client does not use the listener

#### Scenario: A server of an older version

- **GIVEN** a server with no proof route
- **WHEN** a client finds it
- **THEN** the client sends it no token, and the message says to stop it and to start it again

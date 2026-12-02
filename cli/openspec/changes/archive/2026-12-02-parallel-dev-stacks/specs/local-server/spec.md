## MODIFIED Requirements

### Requirement: The server binds the loopback port of its build channel

The server MUST bind `127.0.0.1` only, on the port of its build channel: 8431 for a production build and 8436 for a dev build. A dev build MUST use the value of `INFLEXA_SERVER_PORT` when it is set. A value that is not a whole number from 1 to 65535 MUST stop each command with an error that names the variable. A production build MUST NOT read or check the variable. It MUST bind the port before it writes the discovery file. Thus a second server on the same port fails at the bind, and it never replaces the file of the server that holds the port. A server MUST NOT write the discovery file when that file names a live server of this host, with a different pid, on a port other than its own port. It MUST stop with an error that names the discovery file, and the pid and the port of that server. A record on the own port of the server is stale, because the bind succeeded, and the server MUST replace it. A discovery file that exists but cannot be read MUST stop the server with an error that names the file. A failed bind MUST name the pid of the running server when the discovery file names a live server on that port. Otherwise the message MUST say that a different process holds the port.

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
- **THEN** it binds port 8431

#### Scenario: A bad port stops the command

- **WHEN** a dev build runs with `INFLEXA_SERVER_PORT=abc`
- **THEN** the command stops with an error that names `INFLEXA_SERVER_PORT`

### Requirement: One local server holds the runtime and the local stores

Each data home MUST have one server process for each build channel. One OS user has one data home, unless a build gets a different data home from `XDG_DATA_HOME`. That process MUST hold the harness runtime, the SQLite database, the provenance recorder, and the package store work. The TUI, each `instance` command, and a later GUI MUST be clients of its HTTP API under `/api/v1`. A client MUST NOT boot the harness runtime, and it MUST NOT open the SQLite database. The one exception is the dev `run --plan`, which boots its own runtime. The runtime lock refuses it while a server runs.

The server MUST give no guarantee that the harness and Cortex do not give together. Thus it adds a coordination item only when the harness does not enforce it and a client breaks without it.

The server MUST read the input paths and the anchor markers off the event loop, so a folder on a hung mount stops only its own request.

#### Scenario: Two clients see one state

- **GIVEN** a TUI that is open on an analysis
- **WHEN** a different terminal runs `inflexa project new p1`
- **THEN** the TUI reads the new project at its next read, because both clients use the same server

#### Scenario: A client opens no runtime

- **WHEN** the TUI starts on an analysis
- **THEN** it reads the boot phase from `GET /api/v1/server`, and its own process boots no harness runtime

### Requirement: The discovery file names the running server

After the bind, the server MUST write the discovery file `<default data root>/server.json`, or `server.dev.json` for a dev build. The default data root is `inflexa` under the data home of the platform. `INFLEXA_DATA_DIR` and `dataDir` do not move the file, because the server is one for each data home: each client must find the one server, whatever its data root. The file MUST hold the pid, the port, the bearer token, the package version, the API version, the start time, the build channel, the machine id, the host name, and the start token of the process. The server MUST write it with mode 0600, through a temporary file and a rename, so that a reader never sees a part of the file. At its exit, the server MUST remove the file only when the file names its own pid.

A client MUST read the file again at each request. Thus a client that outlives a restart of the server sends the new token.

`INFLEXA_SERVER_FILE` MUST replace the path of the file. A client under this variable MUST NOT start a server, because a different owner starts and stops that server, for example a test.

#### Scenario: The file holds the token with a narrow mode

- **WHEN** the server binds its port
- **THEN** the discovery file exists with mode 0600, and it holds the pid, the port, the token, the versions, the start time, the channel, the machine id, the host name, and the start token of the process

#### Scenario: A stop removes only its own file

- **GIVEN** a discovery file that names a different pid
- **WHEN** the server exits
- **THEN** the file stays

#### Scenario: A test names its own server

- **GIVEN** `INFLEXA_SERVER_FILE` names the discovery file of a test server
- **WHEN** an `instance` command runs and the server does not answer
- **THEN** the command fails with the instruction to start the server, and it starts no server

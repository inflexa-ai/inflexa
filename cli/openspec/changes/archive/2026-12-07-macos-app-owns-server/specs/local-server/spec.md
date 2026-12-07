## MODIFIED Requirements

### Requirement: The discovery file names the running server

After the bind, the server MUST write the discovery file `<default data root>/server.json`, or `server.dev.json` for a dev build. The default data root is `inflexa` under the data home of the platform. `INFLEXA_DATA_DIR` and `dataDir` do not move the file, because the server is one for each data home: each client must find the one server, whatever its data root. The file MUST hold the pid, the port, the bearer token, the package version, the API version, the start time, the build channel, the machine id, the host name, the start token of the process, and the install of its binary: the path of the executable and the install channel (`installer`, `homebrew`, `npm`, or `source`). The server MUST write it with mode 0600, through a temporary file and a rename, so that a reader never sees a part of the file. At its exit, the server MUST remove the file only when the file names its own pid.

A client MUST read the file again at each request. Thus a client that outlives a restart of the server sends the new token.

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

### Requirement: A client starts a server when none answers

An `instance` command MUST connect to the server before its action runs. The client MUST read the discovery file and probe `GET /api/v1/server` with a limit of 2 s. A server that answers in any phase counts. A file whose process is dead is stale, and the client MUST remove it, after it reads the file again. The client MUST use the liveness rule of the instance lock: on this machine, a dead pid or a pid with a different start time is a dead process. An answer to the probe that accepts the token proves a server of this machine, whatever machine id the file names. With no such answer, a file of a different machine id names the server of that host, which shares the data folder. The client MUST NOT remove that file or start a server. The command MUST fail with a message that names the host and the file, and that says to stop Inflexa on that host, or to remove the file if that host is gone.

A file with a start token whose process lives but whose port does not answer names a busy server. A file with no start token does not prove that the pid is the server, thus the client MUST go to the start, as for no server. The client MUST then probe again until the server answers, up to 30 s, and it MUST tell the person that it waits. It MUST NOT start a second server, because a second server cannot bind the port. If the process ends during the wait, the file is stale. If the server does not answer within 30 s, the command MUST fail with a message that names the pid, the port, and the server log.

When no server answers, the client MUST take the `server-spawn` lock, read the file again, and run `inflexa server start`. Then it MUST probe until the server answers, up to 30 s. A client that finds the lock held MUST start nothing, and it MUST wait for the server that the holder starts. Thus two clients that find no server start one server. The client MUST tell the person that it starts the server, and it MUST name the server log.

The client MUST compare the package version of the server with its own version. An update replaces the binary, but the old server keeps its old code. When the server is older and has no active work, the client MUST stop the server and start a server of its own version. When the server is older and has active work, the client MUST keep the server, and it MUST tell the person to run `inflexa server stop` when the work ends. The client MUST NOT stop a newer server. A client that starts no server (`INFLEXA_SERVER_FILE`) MUST NOT stop a server.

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

#### Scenario: A server of a different API version

- **WHEN** the server answers with an `apiVersion` that the client does not speak
- **THEN** the command fails, names the two versions, the path and the install channel of each binary, and tells the person to run `inflexa server stop`

### Requirement: The server commands inspect and stop the server

The `server` commands MUST be `machine` or `standalone` commands: none of them starts a server.

- `inflexa server status` MUST show if a server runs. For a running server, it MUST show the pid, the port, the phase, the start time, the versions, the active work, and the log path. For the server and for the client, it MUST show the path and the install channel of the binary, when the discovery file holds them. `--json` MUST give the same data as one JSON document. It MUST write nothing: a stale discovery file stays for `server stop`.
- `inflexa server stop` MUST send the stop request with the mode `now`, or `drain` with `--drain`. Then it MUST wait for the exit of the pid, up to 60 s for `now` and 120 s for `drain`. With no server, it MUST say so and succeed. A stale discovery file MUST be removed. A live pid that does not answer MUST fail with the pid to end.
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
- **THEN** the help lists `status`, `stop`, and `logs`, and not `walk`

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

## ADDED Requirements

### Requirement: The server serves the Inflexa icon at /favicon.ico

Each server MUST answer `GET /favicon.ico` with the Inflexa icon as a PNG, with `Content-Type: image/png`, with no credential. A page of the origin that links no icon, for example a bundle of Inflexa Pro, thus gets the icon from the request that the browser makes.

#### Scenario: A browser asks for the icon

- **WHEN** a request with no credential asks for `/favicon.ico`
- **THEN** the server answers 200 with `Content-Type: image/png` and a body that starts with the PNG signature

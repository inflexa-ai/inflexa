# local-server Specification Delta

## ADDED Requirements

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

## MODIFIED Requirements

### Requirement: A client starts a server when none answers

An `instance` command MUST connect to the server before its action runs. The client MUST read the discovery file and probe `GET /api/v1/server` with a limit of 2 s. A server that answers in any phase counts. A file whose process is dead is stale, and the client MUST remove it, after it reads the file again. The client MUST use the liveness rule of the instance lock: on this machine, a dead pid or a pid with a different start time is a dead process, and the port of such a file MUST get no request. A listener that proves itself is a server of this machine, whatever machine id the file names. With no proof, a file of a different machine id names the server of that host, which shares the data folder. The client MUST NOT remove that file or start a server. The command MUST fail with a message that names the host and the file, and that says to stop Inflexa on that host, or to remove the file if that host is gone.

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

### Requirement: Each API request carries the bearer token or a session cookie

At its start, the server MUST make a random 256-bit token, and it MUST write the token only to the discovery file. Each request to a path under `/api/` MUST send `Authorization: Bearer <token>`, or the valid session cookie of a browser sign-in (refer to "A browser signs in with a one-time link"). The sign-in request `GET /api/v1/session` needs no credential, because its nonce proves it. `GET /api/v1/server/proof` needs none, because a client asks it before it sends a credential. `POST /api/v1/session/nonce` accepts only the bearer token. A request with no valid credential MUST get 401 `unauthorized`. The server MUST compare the token in constant time. The token proves that the caller is a process of the OS user that can read the file. One server serves one OS user, thus each client acts as that user: the ask grants MUST use the one user id `local`, and each client can answer each pending ask.

#### Scenario: A request with no token

- **WHEN** a request to `GET /api/v1/projects` sends no `Authorization` header and no session cookie
- **THEN** the server answers 401 with the error `unauthorized`

#### Scenario: A request with a session cookie

- **GIVEN** a browser that signed in through `inflexa gui`
- **WHEN** the browser sends `GET /api/v1/projects` with its session cookie and no `Authorization` header
- **THEN** the server answers 200 with the projects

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

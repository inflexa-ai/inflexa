## MODIFIED Requirements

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

### Requirement: The server answers only a request to its own address

The host name in the `Host` header of each request MUST be `127.0.0.1`, `localhost`, or `[::1]`, with any port or with no port. Otherwise the server MUST answer 403 `forbidden`. An `Origin` header MUST be `http://` with one of the three names and any port, or absent. The check MUST run on each path, before the credential check. A web page whose host name points at 127.0.0.1 still sends its own host name, and a page cannot change the two headers. Thus the check stops a DNS rebind. The protection depends on the host name, not on the port. An SSH port-forward gives the browser a different local port, and the server MUST accept that port.

A `GET` or a `HEAD` request to a path under `/report-sessions/` MUST also pass with the `Origin` header `null`. The page of a report session has an opaque origin, because it runs in a sandbox, and it sends `Origin: null` when it fetches a font. The `Host` check still runs on that path. Each request to a path under `/api/` with `Origin: null` MUST get 403 `forbidden`.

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

#### Scenario: A sandboxed report page fetches a font

- **WHEN** a `GET` request to `/report-sessions/a1/t1/assets/deps/font.woff2` sends the correct `Host` header and `Origin: null`
- **THEN** the check passes, and the page route answers

#### Scenario: A sandboxed page calls the API

- **WHEN** a request to `/api/v1/projects` sends the correct `Host` header and `Origin: null`
- **THEN** the server answers 403 `forbidden`

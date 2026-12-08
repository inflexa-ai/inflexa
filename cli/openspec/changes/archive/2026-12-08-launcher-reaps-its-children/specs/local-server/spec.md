## MODIFIED Requirements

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

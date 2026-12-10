## MODIFIED Requirements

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

# Spec Delta

## ADDED Requirements

### Requirement: The server restarts into a new process

`POST /api/v1/server/restart` MUST take the body of the shutdown route (`{mode}`), start a successor server process, then stop in that mode, and answer 202 with the accepted stop. The successor MUST wait for the exit of the old process, then bind the same port, write a new discovery file, and boot with the saved settings. The route works in each phase. A restart during a stop MUST start no second successor. A successor that cannot start MUST answer 500 `internal_error`, and the server MUST NOT stop. The successor MUST take over the browser sessions of its predecessor through a 0600 file that holds only the session digests, and the pid and the start token of the predecessor. The predecessor MUST give its pid and its start token on the argv of the successor. The successor MUST delete the file at the read, and take the digests only when the pid and the start token equal those of the argv. A shutdown request or a stop signal during a restart MUST end the successor, and no handover file MUST stay.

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

## MODIFIED Requirements

### Requirement: The runtime boots behind the routes

The server MUST start the boot of the harness runtime after it binds its port and writes the discovery file. The boot MUST make the containers, the proxy, and the embedder ready, and then boot the runtime with no analysis. The runtime MUST resolve the farm inventory of each analysis from the session of each call.

`GET /api/v1/server` MUST give the phase (`setup_required`, `starting`, `ready`, or `failed`), the versions, and the start time. It MUST add the model connection in the phase `ready`, and the boot error in the phase `failed`. A route that needs the runtime MUST give 503 `unavailable`, with the phase in `details.phase`, until the phase is `ready`. A route that needs only SQLite or the disk MUST work in each phase. `POST /api/v1/server/boot` MUST start the boot again after `setup_required` or `failed`, and answer 202. It MUST do nothing while a boot runs or after a boot succeeded. A runtime that is `ready` never boots again in the same process.

The message of the 503 `unavailable` MUST name the phase. In the phase `failed`, it MUST also give the cause and say that the server boots again after `inflexa up`.

The boot MUST NOT ask for a provider login, also in a terminal. A missing login is the setup step `connection`: the boot attempt ends in `setup_required`. A dead login MUST fail the boot with the reason `sign_in_required` and the remedy `inflexa up` in a terminal. Each other fault of the containers, the proxy, and the embedder MUST fail the boot with the reason `infra_unready`. A fault of the harness boot MUST keep the `type` of the harness error as its reason.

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
- **THEN** no prompt appears, the phase is `failed`, and the boot error has the reason `sign_in_required` and names `inflexa up`

#### Scenario: A boot again after the setup

- **GIVEN** a server in `setup_required` with only `connection` missing
- **WHEN** a provider credential file appears and a client sends `POST /api/v1/server/boot`
- **THEN** the server answers 202, the phase is `starting`, and the runtime boots with no restart of the process

#### Scenario: No second boot after ready

- **GIVEN** a server in the phase `ready`
- **WHEN** a client sends `POST /api/v1/server/boot`
- **THEN** the server answers 202 with the phase `ready`, and no boot attempt starts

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

- **GIVEN** a server in `setup_required` with `connection` missing
- **WHEN** the person runs `inflexa up` in a terminal and signs in
- **THEN** the command sends `POST /api/v1/server/boot`, and the server boots

### Requirement: The license routes give the state of the GUI and take a credential

The routes under `/api/v1/license` MUST accept only the bearer token or a session cookie, the same as each other `/api/` route.

- `GET /api/v1/license` MUST answer 200 with the state: `signed_out` with a `notice`, `signing_in` with `userCode`, `verificationUri`, and `expiresAt`, `checking`, `unlicensed`, `ready` with `version` and an optional `source`, or `failed` with a `message`. `source` is the source of the last licensed answer. It is absent when that answer had no source, and when an activation gets no answer from Nexus and serves the recorded bundle. A daily question with no answer keeps the current `source`.
- `POST /api/v1/license/sign-in` MUST start the device flow, unless one runs, and answer 202 with the state.
- `POST /api/v1/license/check` MUST start an activation when the state is `idle`, `signed_out`, `unlicensed`, or `failed`, and answer 202 with the state. The page sends it at each load. Thus a person who got a seat, or who signed in with `inflexa auth login`, loads the page again.
- `POST /api/v1/license/sign-out` MUST sign the user out and answer 200 with the state `signed_out` and no notice. It MUST delete the license key, revoke the refresh token at Auth0 when it can, and delete the stored sign-in. It MUST end each browser session and each sign-in nonce of `inflexa gui`. A device flow that started before the sign-out, or whose start ran during it, MUST end with no effect: it shows no code, and it stores no sign-in. A sign-in that a client starts during a sign-out MUST start after it, and after a sign-out that succeeded it MUST start a new device flow. A failed delete MUST answer 500 `internal_error`, and it MUST change no license state and no browser session, except a device flow that the person confirmed during the delete: it stored nothing, thus it ends at `signed_out` with a notice. The sign-out deletes the license key and the stored sign-in each apart from the other: a file that it deleted before the failure stays deleted, and a new sign-out deletes the rest. A revocation of the refresh token that succeeded before the failure stays. An activation that runs at the sign-out MUST settle at `signed_out`.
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

#### Scenario: A sign-out with no sign-in

- **GIVEN** no stored sign-in and no license key
- **WHEN** a client sends `POST /api/v1/license/sign-out`
- **THEN** the server answers 200 with the state `signed_out`

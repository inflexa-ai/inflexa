# Spec Delta

## MODIFIED Requirements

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

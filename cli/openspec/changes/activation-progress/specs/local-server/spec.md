## MODIFIED Requirements

### Requirement: The activation page signs in or takes a license key

The page MUST read its state from `GET /api/v1/license` each 2 s. The page MUST offer the sign-in with the device flow and a field for a license key, as two choices with the word "or" in the middle of the line between them. During the sign-in, it MUST show the code, a link that opens the verification page, and the field for a license key. While the server downloads the bundle, the page MUST show a progress bar, the bytes that arrived, the total bytes when the state gives them, and a text that says that Inflexa downloads Inflexa Pro. When the state is `ready`, the page MUST load again. User text MUST say "Inflexa Pro". The text of the page MUST name no terminal command.

#### Scenario: The person signs in

- **GIVEN** a signed-in browser on the activation page
- **WHEN** the person selects the sign-in
- **THEN** the page shows the code of the device flow and a link to the verification page

#### Scenario: Two choices

- **WHEN** the state is `signed_out`
- **THEN** the page shows the "Sign in" button, a line with the word "or" in its middle, and the license key form

#### Scenario: A download of the bundle

- **WHEN** the state is `checking` with `download`
- **THEN** the page shows a progress bar, the bytes, and a text that says that Inflexa downloads Inflexa Pro

#### Scenario: A user with no seat

- **WHEN** the state is `unlicensed`
- **THEN** the page tells the person to ask an organization admin for a license seat, or to write to `sales@inflexa.ai`

#### Scenario: A browser that is not signed in

- **WHEN** `GET /api/v1/license` answers 401
- **THEN** the page tells the person that this browser is not signed in to the Inflexa server, and it names no terminal command

### Requirement: The license routes give the state of the GUI and take a credential

The routes under `/api/v1/license` MUST accept only the bearer token or a session cookie, the same as each other `/api/` route.

- `GET /api/v1/license` MUST answer 200 with the state: `signed_out` with a `notice`, `signing_in` with `userCode`, `verificationUri`, and `expiresAt`, `checking` with an optional `download`, `unlicensed`, `ready` with `version` and an optional `source`, or `failed` with a `message`. `source` is the source of the last licensed answer. It is absent when that answer had no source, and when an activation gets no answer from Nexus and serves the recorded bundle. A daily question with no answer keeps the current `source`.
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

## ADDED Requirements

### Requirement: The checking state gives the progress of the bundle download

While the server downloads the bundle of Inflexa Pro, the state `checking` MUST carry `download` with `bytes`, the count of bytes that arrived, and `totalBytes`, the size that the bucket declared, or `null` when the bucket declared no usable size. When no download runs, the state `checking` MUST carry no `download`. A progress event that arrives after a different state replaced `checking` MUST NOT change the state.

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

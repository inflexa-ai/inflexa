## MODIFIED Requirements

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

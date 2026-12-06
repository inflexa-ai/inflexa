## MODIFIED Requirements

### Requirement: The license routes give the state of the GUI and take a credential

The routes under `/api/v1/license` MUST accept only the bearer token or a session cookie, the same as each other `/api/` route.

- `GET /api/v1/license` MUST answer 200 with the state: `signed_out` with a `notice`, `signing_in` with `userCode`, `verificationUri`, and `expiresAt`, `checking`, `unlicensed`, `ready` with `version` and an optional `source`, or `failed` with a `message`. `source` is the source of the last licensed answer. It is absent when that answer had no source, and when an activation gets no answer from Nexus and serves the recorded bundle. A daily question with no answer keeps the current `source`.
- `POST /api/v1/license/sign-in` MUST start the device flow, unless one runs, and answer 202 with the state.
- `POST /api/v1/license/check` MUST start an activation when the state is `idle`, `signed_out`, `unlicensed`, or `failed`, and answer 202 with the state. The page sends it at each load. Thus a person who got a seat, or who signed in with `inflexa auth login`, loads the page again.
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

## ADDED Requirements

### Requirement: GET /api/v1/me gives the identity of the stored sign-in

`GET /api/v1/me` MUST answer with the identity of the stored sign-in: `name`, `email`, `subject`, and `picture` from the claims of the ID token, each only when the claim is present and not empty. `picture` MUST be an `https:` URL. A claim of a different form gives no `picture`, and the other claims stay.

#### Scenario: An ID token with a picture

- **GIVEN** a stored sign-in whose ID token has `"picture": "https://cdn.example/a.png"`
- **WHEN** a client sends `GET /api/v1/me`
- **THEN** the answer has `"picture": "https://cdn.example/a.png"`

#### Scenario: An ID token with no picture

- **GIVEN** a stored sign-in whose ID token has no `picture` claim
- **WHEN** a client sends `GET /api/v1/me`
- **THEN** the answer has no `picture`, and it has the name and the email

#### Scenario: A picture that is not https

- **GIVEN** a stored sign-in whose ID token has `"picture": "javascript:alert(1)"`
- **WHEN** a client sends `GET /api/v1/me`
- **THEN** the answer has no `picture`, and `claimsDecoded` is true

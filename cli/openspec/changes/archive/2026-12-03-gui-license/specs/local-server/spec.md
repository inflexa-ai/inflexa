## ADDED Requirements

### Requirement: /gui/ shows the activation page until Inflexa Pro is ready

Each server MUST redirect `/gui` to `/gui/`. While the server has no licensed bundle to serve, each `GET /gui/*` MUST give the activation page. The page holds no state and no credential, and it gets `Cache-Control: no-store`. Its `Content-Security-Policy` MUST permit only its own inline script and style, and connections to its own origin. A request to `/gui/` MUST start an activation only when none ran after the server start. A request with no credential MUST NOT make the server ask Nexus again.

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

### Requirement: The activation page signs in or takes a license key

The page MUST read its state from `GET /api/v1/license` each 2 s. A browser with no session cookie MUST see the instruction to run `inflexa gui`. The page MUST offer the sign-in with the device flow and a field for a license key. During the sign-in, it MUST show the code, a link that opens the verification page, and the field for a license key. When the state is `ready`, the page MUST load again. User text MUST say "Inflexa Pro".

#### Scenario: The person signs in

- **GIVEN** a signed-in browser on the activation page
- **WHEN** the person selects the sign-in
- **THEN** the page shows the code of the device flow and a link to the verification page

#### Scenario: A user with no seat

- **WHEN** the state is `unlicensed`
- **THEN** the page tells the person to ask an organization admin for a license seat, or to write to `sales@inflexa.ai`

#### Scenario: A browser that is not signed in

- **WHEN** `GET /api/v1/license` answers 401
- **THEN** the page tells the person to run `inflexa gui`

### Requirement: The license routes give the state of the GUI and take a credential

The routes under `/api/v1/license` MUST accept only the bearer token or a session cookie, the same as each other `/api/` route.

- `GET /api/v1/license` MUST answer 200 with the state: `signed_out` with a `notice`, `signing_in` with `userCode`, `verificationUri`, and `expiresAt`, `checking`, `unlicensed`, `ready` with `version`, or `failed` with a `message`.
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

### Requirement: The server serves the bundle of Inflexa Pro at /gui/

When the server has a licensed bundle, `GET /gui/<path>` MUST serve the file at `<path>` of the bundle. Each other path under `/gui/` MUST give `index.html`. A path that leaves the bundle MUST get 404: a `..` part, an encoded separator, or a symbolic link to a file outside. An absent path under `/gui/assets/` MUST get 404, because an old tab must not cache `index.html` as an asset. Each file MUST get the content type of its extension and `X-Content-Type-Options: nosniff`.

#### Scenario: A deep link

- **WHEN** a browser requests `/gui/analyses/a1`, and the bundle has no such file
- **THEN** the server answers 200 with `index.html`

#### Scenario: A path that leaves the bundle

- **WHEN** a browser requests `/gui/%2e%2e/license-key`
- **THEN** the server answers 404

#### Scenario: The content type

- **WHEN** a browser requests `/gui/assets/index-a1b2.js`
- **THEN** the response has `Content-Type: text/javascript; charset=utf-8` and `X-Content-Type-Options: nosniff`

### Requirement: The bundle responses carry the cache rule and the policy of the page

A file of the bundle under `/gui/assets/` has a hash in its name. It MUST get `Cache-Control: public, max-age=31536000, immutable`. Each other file and `index.html` MUST get `Cache-Control: no-cache`. `index.html` MUST get a `Content-Security-Policy` that permits scripts and connections of its own origin only. The policy MUST also permit each inline script of `index.html` by its SHA-256.

#### Scenario: A hashed asset

- **WHEN** a browser requests `/gui/assets/index-a1b2.js`
- **THEN** the response has `Cache-Control: public, max-age=31536000, immutable`

#### Scenario: The page

- **WHEN** a browser requests `/gui/`
- **THEN** the response has `Cache-Control: no-cache` and a `Content-Security-Policy` with `script-src 'self'` and `connect-src 'self'`

#### Scenario: The page holds no credential

- **WHEN** a browser requests `/gui/` with the session cookie of the server
- **THEN** the request carries no cookie, because the cookie has `Path=/api`, and the page holds no token

## REMOVED Requirements

### Requirement: The server serves a placeholder page at /gui/

**Reason**: `/gui/` serves Inflexa Pro, or the activation page while the server has no licensed bundle.

**Migration**: None. The placeholder page had no user.

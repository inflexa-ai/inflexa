# license-access Specification

## Purpose
How the CLI proves a license to Nexus and gets Inflexa Pro: the credentials, the install ID, the calls to the license routes, the bundle download, the daily license question, and the offline limit.

## Requirements

### Requirement: The Nexus URL is baked into the build

The CLI MUST read the Nexus URL from `INFLEXA_API_ORIGIN` through `bakedEnv`, the same as the Auth0 values. A release build MUST refuse to build without it. When a dev run has no value, each license operation MUST fail with an error that names `INFLEXA_API_ORIGIN`. The origin MUST be `https:`, or `http:` on a loopback host, with no path, because the server sends a credential to it. A release build MUST refuse a different value. Each other command MUST work as before.

#### Scenario: A dev run with no Nexus URL

- **GIVEN** a dev run with no `INFLEXA_API_ORIGIN`
- **WHEN** the server asks for the license
- **THEN** the error names `INFLEXA_API_ORIGIN`, and the server sends no request

#### Scenario: A release build with no Nexus URL

- **WHEN** `bun run build` runs with no `INFLEXA_API_ORIGIN`
- **THEN** the build fails before it compiles, and it names `INFLEXA_API_ORIGIN`

### Requirement: Each call to Nexus carries the install ID and the CLI version

Each request to a license route of Nexus MUST send `X-Inflexa-Install-ID` and `X-Inflexa-CLI-Version`. The install ID MUST be a random UUID that the CLI makes one time and keeps in `<data>/install-id`. A file that holds no UUID MUST get a new UUID. The ID MUST hold no data about the computer. The CLI version MUST be the version of the CLI package, with no `v` prefix.

#### Scenario: The first call makes the install ID

- **GIVEN** a data folder with no `install-id`
- **WHEN** the server calls Nexus two times
- **THEN** the server writes one UUID to `install-id`, and the two calls send that UUID

#### Scenario: The CLI version header

- **WHEN** the CLI 1.4.0 calls a license route
- **THEN** the request carries `X-Inflexa-CLI-Version: 1.4.0`

### Requirement: The license key wins over the signed-in user

The credential of a license call MUST be the license key when `<data>/license-key` holds a valid key: 1 to 256 printable ASCII characters, with no space. A file with other text names no key. Otherwise it MUST be the access token of the signed-in user. With no key and no stored sign-in, the server has no credential. The server MUST write the key file with mode `0600`, through a write to a temporary file and a rename. A refresh of the token that Auth0 refuses with a 4xx means no sign-in.

#### Scenario: A key and a sign-in

- **GIVEN** a stored license key and a stored sign-in
- **WHEN** the server asks for the license
- **THEN** it calls `GET /api/v1/license-key` with `X-Inflexa-License-Key`, and it sends no `Authorization` header

#### Scenario: A key file that a hand edit broke

- **GIVEN** a key file whose key holds a line break in its middle
- **WHEN** the server asks for the license
- **THEN** the server has no key, and it sends no `X-Inflexa-License-Key` header

#### Scenario: The key file mode

- **WHEN** the person enters a license key
- **THEN** `<data>/license-key` holds the key with mode `0600`

### Requirement: The server asks Nexus for the license of the credential

With an access token, the server MUST call `GET {nexus}/api/v1/me/license` with `Authorization: Bearer <token>`. With a key, it MUST call `GET {nexus}/api/v1/license-key` with `X-Inflexa-License-Key`. The answer is `licensed`, `unlicensed`, `refused`, or `no answer`. A 200 with `licensed: true` or `false` gives the first two. A 401 gives `refused`. A 403 for a token on the license route also gives `refused`, because a token without `read:license` gets it. Each other status, a network failure, a timeout, or a body whose `licensed` does not parse gives `no answer`. The display fields of a licensed answer do not decide the answer. A license call MUST follow no redirect: a redirect gives `no answer`, and no request goes to its location.

#### Scenario: A licensed user

- **WHEN** Nexus answers 200 with `{"licensed": true}`
- **THEN** the answer is `licensed`, and the server writes the time of the answer to `<data>/license.json`

#### Scenario: A user with no seat

- **WHEN** Nexus answers 200 with `{"licensed": false}`
- **THEN** the answer is `unlicensed`, and the server removes the time of the last licensed answer

#### Scenario: A sign-in from before the scope

- **GIVEN** a stored sign-in whose token has no `read:license`
- **WHEN** Nexus answers 403 on `GET /api/v1/me/license`
- **THEN** the answer is `refused`, the server removes the time of the last licensed answer, and the activation page asks for a new sign-in

#### Scenario: A redirect

- **WHEN** Nexus answers a license call with a redirect
- **THEN** the answer is `no answer`, and the server sends no request to the new location

#### Scenario: Nexus does not answer

- **WHEN** the request fails, or Nexus answers 503
- **THEN** the answer is `no answer`, and the server keeps the time of the last licensed answer

### Requirement: A refused license key is deleted

When Nexus answers 401 for a license key, staff revoked the key, or it is not a key. The server MUST delete `<data>/license-key`. The activation page then shows again, with a message that the key is not valid.

#### Scenario: A revoked key

- **GIVEN** a stored license key that staff revoked
- **WHEN** the server asks Nexus for the license
- **THEN** Nexus answers 401, the server deletes the key file, and it removes the time of the last licensed answer

### Requirement: The server gets the bundle of its CLI version one time

The server MUST call the bundle route of the credential when it has no bundle, or when a different CLI version selected its bundle. The bundle route is `GET /api/v1/me/license/bundle` or `GET /api/v1/license-key/bundle`, with no query. The server MUST record the version and the CLI version in `<data>/license.json`. A recorded bundle counts only when its folder holds `index.html`. Otherwise the server MUST serve the recorded bundle and not call the route. An update apply also calls the route, and installs the offer when its version is not the served version. An update apply MUST NOT apply a license outcome: an answer of the route that is not an offer, or no credential, fails the apply, and the server changes no license state, no key, no record, and no browser session. The update check is the one owner of the license state.

#### Scenario: The first activation

- **GIVEN** a licensed credential and no bundle
- **WHEN** the server activates the GUI
- **THEN** it calls the bundle route, and it records the version that Nexus gave

#### Scenario: A server restart

- **GIVEN** a bundle that this CLI version selected
- **WHEN** the server activates the GUI again
- **THEN** it asks for the license only, and it does not call the bundle route

#### Scenario: A recorded bundle that is gone

- **GIVEN** a record of the bundle `v1.2.3`, and no folder `<data>/gui/v1.2.3/`
- **WHEN** the server activates the GUI
- **THEN** it calls the bundle route

#### Scenario: A CLI update

- **GIVEN** a bundle that the CLI 1.3.0 selected
- **WHEN** the CLI 1.4.0 activates the GUI
- **THEN** it calls the bundle route, and it installs the version that Nexus gives

#### Scenario: An update apply

- **GIVEN** a served bundle `v1.2.3`, and an offer of `v1.3.0`
- **WHEN** an update apply runs
- **THEN** it calls the bundle route, and it serves and records `v1.3.0`

#### Scenario: An apply whose key the bundle route refuses

- **GIVEN** a served bundle, a license key, and a browser session
- **WHEN** the bundle route answers 401 to an update apply
- **THEN** the apply fails with its error, and the key, the record, the served bundle, and the browser session stay

### Requirement: The server installs a bundle only after its SHA-256 matches

The server MUST refuse a bundle response whose `version` is not a release tag such as `v1.2.3`, or whose `sha256` is not 64 lowercase hex characters. The `url` MUST be `https:`, and the download MUST follow no redirect. It MUST stream the download to a file, with a limit of 256 MiB. The download MUST send no credential and no install ID. It MUST compare the SHA-256 of the file with `sha256`. A mismatch MUST install nothing, and the GUI shows the failure.

#### Scenario: A file that does not match

- **WHEN** the SHA-256 of the downloaded file differs from `sha256`
- **THEN** the server installs nothing, and the activation page names the failed integrity check

#### Scenario: A bad version

- **WHEN** the bundle response gives the version `../x`
- **THEN** the server downloads nothing, and it writes nothing to the data folder

### Requirement: The extract writes only inside the version folder

The server MUST extract the bundle to a staging folder in `<data>/gui/`, and then rename it to `<data>/gui/<version>/`. No entry of the archive MUST write outside the staging folder. This includes an absolute path, a `..` part, and a symbolic link. The bundle MUST hold `index.html` at its root, or the server installs nothing. After the install, the server MUST delete each other folder in `<data>/gui/`, but the folder of the bundle that it serves. A dev build uses `<data>/gui-dev/` and `<data>/license.dev.json`, thus a dev server never deletes the bundle of a production server.

#### Scenario: An entry that leaves the folder

- **WHEN** the archive holds the entries `../evil` and `/tmp/evil`
- **THEN** no file is written outside `<data>/gui/`

#### Scenario: A symbolic link that leaves the folder

- **WHEN** the archive holds a link `d` to `/tmp`, an entry `d/x`, and a link to `../../license-key`
- **THEN** no file is written outside the staging folder, and no link that leaves it exists

#### Scenario: An old version

- **GIVEN** an installed bundle `v1.2.3` that the server does not serve
- **WHEN** the server installs `v1.3.0`
- **THEN** `<data>/gui/` holds only `v1.3.0`

#### Scenario: An update keeps the served folder

- **GIVEN** a server that serves `v1.2.3`, and an installed bundle `v1.1.0`
- **WHEN** an update installs `v1.3.0`
- **THEN** `<data>/gui/` holds `v1.2.3` and `v1.3.0`

### Requirement: The GUI works offline for 10 days after the last licensed answer

When Nexus gives no answer, the server MUST serve the recorded bundle, if one exists. This is true only until 10 days after the last licensed answer. A licensed answer with a time after now counts as expired. After the limit, or with no recorded bundle, the activation page MUST say that Inflexa cannot reach the license server.

#### Scenario: Offline after 3 days

- **GIVEN** a licensed answer 3 days ago and a recorded bundle
- **WHEN** the server activates the GUI and Nexus does not answer
- **THEN** the server serves the recorded bundle

#### Scenario: Offline after 11 days

- **GIVEN** a licensed answer 11 days ago
- **WHEN** the server activates the GUI and Nexus does not answer
- **THEN** the server shows the activation page with the message about the license server

### Requirement: The server asks for the license one time each day while a browser session exists

While the server serves the bundle and a browser session exists, it MUST ask Nexus for the license. It asks 24 hours after the last question, also after a question with no answer. The server MUST delete each browser session for `unlicensed`, for `refused`, and for no credential. For `no answer`, the sessions MUST continue until 10 days after the last licensed answer. Then the server MUST delete each session.

#### Scenario: A seat that an admin released

- **GIVEN** a browser session, and a license answer 24 hours ago
- **WHEN** the daily question gets `{"licensed": false}`
- **THEN** the server deletes each browser session, and the next API request of the browser gets 401

#### Scenario: No session

- **GIVEN** no browser session
- **WHEN** a day passes
- **THEN** the server does not call Nexus

#### Scenario: A day with no answer

- **GIVEN** a browser session and a licensed answer 2 days ago
- **WHEN** the daily question gets no answer
- **THEN** each browser session continues

### Requirement: Only the GUI calls Nexus

The server MUST call Nexus only for these causes: a request to `/gui/`, a request to a license route, the daily question with a browser session, the update check, and an update apply. The boot, the TUI, and each other command MUST NOT call Nexus.

#### Scenario: A server that serves the TUI only

- **WHEN** the server boots, and the TUI uses it for a day
- **THEN** the server sends no request to Nexus

### Requirement: A licensed answer carries the source of the license

A licensed answer MUST carry the source of the license when Nexus sends its display fields. For a token, the source is `{kind: "user", organizations}` from the `organizations` list of `GET /api/v1/me/license`, each with `id` and `name`. For a key, the source is `{kind: "key", nickname, organization}` from `key.nickname` and `organization` of `GET /api/v1/license-key`. An answer with no display fields, with display fields that do not parse, or with an empty `organizations` list, MUST stay `licensed` with no source.

#### Scenario: A signed-in user with organizations

- **WHEN** Nexus answers 200 with `{"licensed": true, "organizations": [{"id": "<uuid>", "name": "Acme"}]}`
- **THEN** the answer is `licensed` with the source `{kind: "user", organizations: [{id: "<uuid>", name: "Acme"}]}`

#### Scenario: A license key with a nickname

- **WHEN** Nexus answers 200 with `{"licensed": true, "key": {"nickname": "Lab PC 1"}, "organization": {"id": "<uuid>", "name": "Acme"}}`
- **THEN** the answer is `licensed` with the source `{kind: "key", nickname: "Lab PC 1", organization: {id: "<uuid>", name: "Acme"}}`

#### Scenario: An older Nexus

- **WHEN** Nexus answers 200 with `{"licensed": true}`
- **THEN** the answer is `licensed` with no source

#### Scenario: A display field that does not parse

- **WHEN** Nexus answers 200 with `{"licensed": true, "organizations": "Acme"}`
- **THEN** the answer is `licensed` with no source

#### Scenario: An empty list of organizations

- **WHEN** Nexus answers 200 with `{"licensed": true, "organizations": []}`
- **THEN** the answer is `licensed` with no source

### Requirement: The daily question refreshes the source

When the daily question gets a licensed answer while the server serves the bundle, the state `ready` MUST take the source of that answer.

#### Scenario: A renamed organization

- **GIVEN** a server in the state `ready` with the organization `Acme`, and a browser session
- **WHEN** the daily question gets a licensed answer with the organization `Acme Labs`
- **THEN** the state `ready` carries the organization `Acme Labs`

#### Scenario: A daily answer with no display fields

- **GIVEN** a server in the state `ready` with a source, and a browser session
- **WHEN** the daily question gets `{"licensed": true}`
- **THEN** the state `ready` has no source

#### Scenario: A daily question with no answer

- **GIVEN** a server in the state `ready` with a source, a browser session, and a licensed answer 2 days ago
- **WHEN** the daily question gets no answer
- **THEN** the state `ready` keeps its source

### Requirement: A licensed answer gives the latest bundle version

The server MUST read `bundleVersion` of a licensed answer of `GET /api/v1/me/license` and `GET /api/v1/license-key` as the latest bundle of Inflexa Pro. An answer with no `bundleVersion`, or with a value that is not a string, MUST stay licensed and give no latest bundle.

#### Scenario: An answer with the bundle version

- **WHEN** Nexus answers `{"licensed": true, "bundleVersion": "v0.4.1"}`
- **THEN** the license is licensed, and the latest bundle is `v0.4.1`

#### Scenario: An answer of an older Nexus

- **WHEN** Nexus answers `{"licensed": true}`
- **THEN** the license is licensed, and the server knows no latest bundle

### Requirement: The update check asks for the license

While the server serves the bundle, the update check MUST ask Nexus for the license, also within a day of the last question. Its outcome MUST apply as the outcome of the daily question applies. While the server serves no bundle, or while an activation runs, the update check MUST NOT ask Nexus.

#### Scenario: A seat that an admin released

- **GIVEN** a browser session and a served bundle
- **WHEN** the update check gets `{"licensed": false}`
- **THEN** the server deletes each browser session, and `/gui/` shows the activation page

#### Scenario: The activation page

- **GIVEN** a server on the activation page
- **WHEN** a client sends `POST /api/v1/updates/check`
- **THEN** the server sends no request to Nexus

# Spec Delta

## ADDED Requirements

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

## MODIFIED Requirements

### Requirement: Only the GUI calls Nexus

The server MUST call Nexus only for these causes: a request to `/gui/`, a request to a license route, the daily question with a browser session, the update check, and an update apply. The boot, the TUI, and each other command MUST NOT call Nexus.

#### Scenario: A server that serves the TUI only

- **WHEN** the server boots, and the TUI uses it for a day
- **THEN** the server sends no request to Nexus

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

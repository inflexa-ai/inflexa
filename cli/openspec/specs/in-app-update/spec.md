# in-app-update Specification

## Purpose
Lets a user of Inflexa Pro find and apply the latest CLI and the latest bundle from the app with one button, through the local server, with no terminal step.

## Requirements

### Requirement: The update routes give the state of the updates

`GET /api/v1/updates`, `POST /api/v1/updates/check`, and `POST /api/v1/updates/apply` MUST each answer with the body `{cli: {current, latest}, bundle: {current, latest}, available, checkedAt, apply: {state, error}}`. Each version has no leading `v`. The routes need the credential of each `/api/` route, and their shape MUST NOT change with `API_VERSION`.

#### Scenario: Before the first check

- **GIVEN** a server that serves the bundle `v0.4.0` and runs the CLI `0.29.5`
- **WHEN** a client sends `GET /api/v1/updates`
- **THEN** the server answers 200 with `{"cli": {"current": "0.29.5", "latest": null}, "bundle": {"current": "0.4.0", "latest": null}, "available": false, "checkedAt": null, "apply": {"state": "idle", "error": null}}`

#### Scenario: No credential

- **WHEN** a request to `GET /api/v1/updates` has no bearer token and no session cookie
- **THEN** the server answers 401

### Requirement: A latest version is null when its check gave none

`latest` MUST be `null` when the check of that part failed or gave no version. `bundle.current` MUST be `null` when the server serves no bundle. `available` MUST be true when a part has a `current` and a `latest` that are not `null` and not equal. `checkedAt` MUST be the ISO 8601 time of the last check, or `null` before the first one.

#### Scenario: A newer CLI and a license answer with no bundle version

- **GIVEN** a release redirect to `v0.29.6`, and a licensed answer with no `bundleVersion`
- **WHEN** the server checks
- **THEN** `cli.latest` is `0.29.6`, `bundle.latest` is `null`, and `available` is true

#### Scenario: A release read that fails

- **GIVEN** a release read that fails, and a licensed answer with `bundleVersion` equal to the served bundle
- **WHEN** the server checks
- **THEN** `cli.latest` is `null`, `available` is false, and `checkedAt` is the time of the check

#### Scenario: No served bundle

- **GIVEN** a server on the activation page
- **WHEN** a client reads the updates
- **THEN** `bundle.current` and `bundle.latest` are `null`

### Requirement: The server checks while a browser session exists

From the first request to an update route, the server MUST look each minute, and check when a browser session exists and no check ran in the last 30 minutes. `POST /api/v1/updates/check` MUST check at once and answer 200 with the result. A check that runs MUST be joined. A build from source MUST give `cli.latest` `null`. `INFLEXA_NO_UPDATE_NOTIFIER` MUST NOT stop the check.

#### Scenario: No browser session

- **GIVEN** no browser session
- **WHEN** 30 minutes pass
- **THEN** the server reads no release and asks Nexus nothing

#### Scenario: A browser session

- **GIVEN** a browser session and a check 30 minutes ago
- **WHEN** the server looks
- **THEN** the server checks again

#### Scenario: The first read after a restart

- **GIVEN** a successor server that took over a browser session
- **WHEN** the browser sends `GET /api/v1/updates`
- **THEN** the server starts a check, and a later read gives its `checkedAt`

#### Scenario: Check now

- **WHEN** a client sends `POST /api/v1/updates/check`
- **THEN** the server reads the release and asks Nexus, and answers 200 with the new `checkedAt`

#### Scenario: A server that the launcher started

- **GIVEN** a server with `INFLEXA_NO_UPDATE_NOTIFIER=1` in its environment, and a browser session
- **WHEN** the server checks
- **THEN** it reads the release redirect

### Requirement: The apply starts only when an update is available

`POST /api/v1/updates/apply` MUST answer 202 with the body and the state `downloading` when it starts an update. It MUST answer 409 with the body when `available` is false, or when the state is `downloading`, `installing`, or `restarting`. A state `failed` MUST let a new apply start.

#### Scenario: Nothing to update

- **GIVEN** a check that found no newer part
- **WHEN** a client sends `POST /api/v1/updates/apply`
- **THEN** the server answers 409, and it downloads nothing

#### Scenario: An update that runs

- **GIVEN** an apply in the state `downloading`
- **WHEN** a client sends `POST /api/v1/updates/apply`
- **THEN** the server answers 409, and the first apply continues

### Requirement: The apply changes nothing before each part is ready

The apply MUST update each part whose `latest` is not `null` and not its `current`. It MUST download and verify each such part before it changes the CLI or the served bundle. A failure of a download or of a check of a digest MUST change no binary, no served bundle, and no record. Then the state MUST be `failed` with `error.message`. A failure of the CLI install MUST remove the new bundle folder and keep the served bundle.

#### Scenario: A failed CLI download

- **GIVEN** a newer CLI and a newer bundle, and a release asset that answers 500
- **WHEN** the apply runs
- **THEN** the binary, the served bundle, and the license record do not change, no new bundle folder stays, and the state is `failed` with a message

#### Scenario: A bundle with a wrong digest

- **GIVEN** a newer bundle whose SHA-256 is not the digest of the offer
- **WHEN** the apply runs
- **THEN** the served bundle does not change, and the state is `failed` with the message of the integrity check

### Requirement: A bundle update needs no restart

A bundle update MUST install the new bundle folder, record it, and switch the served root of `/gui/` in the same process. The folder that the server served MUST stay until the next update. After a bundle-only update, the state MUST be `idle`, `bundle.current` MUST be the new version, and the server MUST NOT restart.

#### Scenario: A bundle-only update

- **GIVEN** a server that serves `v0.4.0`, and a check that found `v0.4.1`
- **WHEN** the apply runs
- **THEN** `GET /gui/` gives the `index.html` of `v0.4.1`, `bundle.current` is `0.4.1`, the state is `idle`, the server process is the same, and `<data>/gui/v0.4.0/` stays

### Requirement: An install.sh CLI update keeps the previous binary

For an `install.sh` install, the apply MUST download the release asset of `cli.latest` beside the binary and compare its SHA-256 with `SHA256SUMS`. Then it MUST keep the old binary as `<binary>.prev` and rename the new one into its place. Then it MUST run `<binary> --version`, and restart. A failed run, or a successor that does not start, MUST put back `<binary>.prev`, and the state MUST be `failed`. The run of `--version` MUST end within its limit, its descendants included: at the limit the server MUST end the process group of a run that did not exit with SIGKILL, and a run past the limit is a failed run. A run that exits with 0 while a descendant holds its output open MUST give the version that it printed before the limit. Two cases are outside the process group: a descendant of a run that exited before the limit outlives the run, which only closes its pipes, and on Windows, which has no process group, the end reaches the run only.

#### Scenario: A CLI update

- **GIVEN** an `install.sh` binary `0.29.5`, and a release `0.29.6`
- **WHEN** the apply runs
- **THEN** the binary is `0.29.6`, `<binary>.prev` is the old binary, the state is `restarting`, and the server restarts in the mode `drain`

#### Scenario: A successor that does not start

- **GIVEN** a CLI update whose new binary runs, and a successor that cannot start
- **WHEN** the apply runs
- **THEN** the old binary is back in its place, the served bundle does not change, the server keeps running, and the state is `failed` with a message

#### Scenario: A new binary that does not run

- **GIVEN** a release binary whose `--version` exits with 1
- **WHEN** the apply runs
- **THEN** the old binary is back in its place, the server does not restart, and the state is `failed`

#### Scenario: A new binary that ignores SIGTERM

- **GIVEN** a release binary whose `--version` ignores SIGTERM and does not end
- **WHEN** the apply runs
- **THEN** the run ends at its limit, the old binary is back in its place, and the state is `failed` with a message that names the limit

### Requirement: A package manager install runs the command of its manager

For a Homebrew install, the apply MUST run `<prefix>/bin/brew upgrade inflexa-ai/tap/inflexa` with `HOMEBREW_AUTO_UPDATE_SECS=0`. For an npm install in `<prefix>/lib/node_modules`, it MUST run `npm install --global --prefix <prefix> @inflexa-ai/inflexa@latest` with the `npm` of the PATH of the server. Then it MUST run `--version` of the stable path, and restart only when the version changed. The manager command MUST end within 900 s, its descendants included: at the limit the server MUST end the process group of the command with SIGKILL, and the state MUST be `failed`. Two cases are outside the process group: a descendant of a command that exited outlives the run, and on Windows, which has no process group, the end reaches the command only.

#### Scenario: A Homebrew install

- **GIVEN** a server that runs `<prefix>/Cellar/inflexa/0.29.5/bin/inflexa`
- **WHEN** the apply runs
- **THEN** the server runs `<prefix>/bin/brew upgrade inflexa-ai/tap/inflexa`, then `<prefix>/opt/inflexa/bin/inflexa --version`, then restarts

#### Scenario: A manager that installs no new version

- **GIVEN** a `brew upgrade` that exits with 0, and a stable path whose `--version` still gives `0.29.5`
- **WHEN** the apply runs
- **THEN** the server does not restart, and the state is `failed` with a message

#### Scenario: An npm install outside the global folder

- **GIVEN** a server binary under `node_modules/@inflexa-ai/` with no `lib` folder before `node_modules`
- **WHEN** the apply runs
- **THEN** the server changes nothing, and the state is `failed` with a message that names the npm install

#### Scenario: A build from source

- **GIVEN** a server that runs from source
- **WHEN** a client reads the updates
- **THEN** `cli.latest` is `null`

### Requirement: The binary swap keeps the previous binary

Each update of an `install.sh` binary, through the apply or through `inflexa upgrade`, MUST keep the old binary as `<binary>.prev`, where `<binary>` is the path with its links resolved. On macOS and on Linux, the path of the binary MUST name a binary at each moment of the swap. A `.prev` of an earlier update MUST be replaced.

#### Scenario: inflexa upgrade

- **GIVEN** an `install.sh` binary and a `<binary>.prev` of an earlier update
- **WHEN** `inflexa upgrade` installs a newer release
- **THEN** `<binary>.prev` holds the binary that ran before this upgrade

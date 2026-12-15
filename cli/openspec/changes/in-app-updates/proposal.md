# Proposal

## Why

A user of Inflexa Pro gets a new bundle only when the CLI version changes (`gate.ts:280-284`), thus a bundle-only release reaches nobody. The launcher turns off the update notice for each child (`Launcher.swift:239-240`), thus a launcher user never learns of a new CLI. The user must get the latest CLI and the latest bundle from the app with one button, and with no terminal step (inflexa#1036).

## What Changes

- New routes `GET /api/v1/updates`, `POST /api/v1/updates/check`, and `POST /api/v1/updates/apply`, with the body of the contract in the first comment of inflexa#1036. The routes do not change with `API_VERSION`.
- The server checks while a browser session exists, each 30 minutes, and on `POST /check`. The CLI version comes from the `releases/latest` redirect. The bundle version comes from `bundleVersion` of the licensed answer of Nexus. The check is a license question of the gate, thus its outcome applies as the daily question applies it.
- The apply downloads and verifies each part whose latest version is not its current version before it changes anything. A failed download changes nothing.
- A bundle update installs the new folder, keeps the folder that the server served, and switches the root of `/gui/` with no restart. An absent hashed asset under `/gui/assets/` comes from the previous bundle, thus an open tab gets no 404.
- A CLI update of an `install.sh` install keeps the old binary as `<binary>.prev` and renames the new one into its place. A Homebrew or npm install runs the upgrade command of the launcher. The server runs `<new binary> --version` before the restart. Then the drain restart starts the successor from the stable path of the install, not from the Cellar path of the old keg.
- `inflexa upgrade` keeps `<binary>.prev` too. The `.old` file of Windows goes: `.prev` takes its role.
- The macOS launcher puts back `<binary>.prev` when `inflexa --version` fails and the `.prev` binary runs.

## Capabilities

### New Capabilities
- `in-app-update`: the update check and the apply of the CLI and of the bundle from the local server, its routes, and the binary swap with `.prev`.

### Modified Capabilities
- `license-access`: a licensed answer carries `bundleVersion`. An update keeps the bundle folder that the server served.
- `local-server`: `/gui/assets/` serves an absent hashed asset from the previous bundle. The successor of a restart starts from the stable path of the install.
- `macos-launcher`: the app puts back `<binary>.prev` when the found binary does not run.

## Impact

- `src/api/updates.ts` (new), `src/server/routes/updates.ts` (new), `src/modules/update/service.ts` (new), `src/server/app.ts`.
- `src/modules/update/apply.ts`, `src/modules/update/channel.ts`, `src/lib/self_invocation.ts`, `src/server/serve.ts`.
- `src/modules/license/nexus.ts`, `src/modules/license/gate.ts`, `src/modules/license/bundle.ts`, `src/server/routes/gui.ts`.
- `launcher/macos/Sources/LauncherCore/Launcher.swift`.
- No new dependency. No change to `API_VERSION`. No change of a database.

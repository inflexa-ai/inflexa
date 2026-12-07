# Proposal

## Why

A person without a terminal opens Inflexa Pro and cannot see what the app does, because the window text never changes. A Homebrew `inflexa` outside the fixed folders gets a second copy in `~/.local/bin`, and an old `inflexa` stays old. The app exits after `inflexa gui`, and the server and the containers continue to run. Refer to issue #974 and the user decisions D1 and D2 of 2026-12-07.

## What Changes

- The app finds `inflexa` through the `PATH` of the login shell of the user, before the fixed folders. The children of the app use the same `PATH`.
- The app compares the version of the found `inflexa` with its own version, by SemVer 2.0.0 precedence, with local values only. A lower `inflexa` gets an upgrade: `brew upgrade inflexa-ai/tap/inflexa` with the `brew` of its own prefix for a Homebrew install, `inflexa upgrade` for an install of `install.sh`, and `npm install --global --prefix <prefix> @inflexa-ai/inflexa@latest` for an npm install in the global folder of npm. An npm install in a different layout gets no upgrade. A higher or equal `inflexa`, and a version that is not SemVer, get no upgrade. The app installs only when no `inflexa` exists.
- The progress window shows the name of each step and the last line of its output while the step runs. `install.sh` shows the download progress of the binary.
- The app stays open after `inflexa gui`. A click on the Dock icon opens a new tab with `inflexa gui`. Quit runs `inflexa server stop --drain`, then `inflexa down`, then the app exits.
- **BREAKING (app behavior)**: the app no longer reads `inflexa --help` to find an `inflexa` without a `gui` command. The version comparison upgrades each such `inflexa`, because it is older than each app.
- `AppIcon.icns` and `VolumeIcon.icns` hold no 1x 16 px and 32 px entries. macOS 26 decodes those ARGB entries with yellow pixels.
- The server serves `/favicon.ico`, and the activation page links it. The CSP of the activation page permits images of its own origin.
- The server writes the path and the install channel of its binary into the discovery file. The version-mismatch message and `inflexa server status` show the path and the channel of the server binary and of the client binary.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `macos-launcher`: these requirements change:
  - the search through the login shell
  - the upgrade of a lower version, and the removal of the `--help` read
  - the live progress
  - the app that owns the server
  - the icon without 1x 16 px and 32 px entries
- `local-server`: these requirements change:
  - the discovery file holds the path and the install channel of the server binary
  - the API-version mismatch message and `inflexa server status` show the path and the channel of each binary
  - the activation page has a favicon

## Impact

- `cli/launcher/macos/Sources/LauncherCore/Launcher.swift`, `Sources/InflexaPro/main.swift`, `Tests/LauncherCoreTests/LauncherTests.swift`, `Inflexa Pro.app/Contents/Resources/AppIcon.icns`, `VolumeIcon.icns`.
- `install.sh`: the binary download shows a progress bar.
- `cli/src/api/server.ts`, `cli/src/server/serve.ts`, `cli/src/client/api.ts`, `cli/src/client/server.ts`, `cli/src/client/commands/server.ts`, `cli/src/modules/update/channel.ts`, `cli/src/server/app.ts`, `cli/src/server/routes/gui.ts`.
- No new dependency. No change to the setup routes, the wizard, or the ports.

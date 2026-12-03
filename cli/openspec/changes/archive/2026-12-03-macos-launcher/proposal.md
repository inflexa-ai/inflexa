# Proposal

## Why

A person who does not use a terminal must open Inflexa Pro with one click (#941, decision 18 of nexus#263). `inflexa gui` starts the server and opens Inflexa Pro, but only from a terminal, and only when `inflexa` is installed.

## What Changes

- New app `cli/launcher/macos/Inflexa Pro.app`: an `Info.plist` and one bash script. When the person opens it, the script finds `inflexa`, installs it with the `install.sh` of the release when it is missing, and runs `inflexa gui`. A failed step shows a dialog with the error output.
- The app is not signed or notarized. The person opens it one time through System Settings > Privacy & Security > Open Anyway.
- The release workflow copies `install.sh` into the app, puts the app and a link to Applications in `Inflexa-Pro-macOS.dmg`, and attaches the DMG to the release. The person opens the DMG and drags the app to Applications. The DMG goes into `SHA256SUMS` and the provenance attestation.

## Capabilities

### New Capabilities
- `macos-launcher`: the Inflexa Pro app for macOS. It holds how the app finds `inflexa`, installs it, opens Inflexa Pro, reports a failure, and how a release ships it.

### Modified Capabilities

## Impact

- New files under `cli/launcher/macos/`.
- `.github/workflows/release.yml`: a macOS job that builds the DMG, and the DMG in the checksum and attestation lists and in the asset list of the release job.
- No new dependency. No change to the code of the CLI. No server configuration.

# macos-launcher Specification

## Purpose
The Inflexa Pro app for macOS: one click finds or installs `inflexa`, then opens Inflexa Pro in the browser through `inflexa gui`. Each release ships the app in a DMG asset.

## Requirements

### Requirement: The app finds inflexa without the PATH of the shell

The app SHALL look for `inflexa` in `~/.local/bin`, then in `/opt/homebrew/bin`, then in `/usr/local/bin`, then in the `PATH` that macOS gives the app. The app SHALL run `inflexa` with these folders before that `PATH`, so that the server that `inflexa gui` starts finds the tools in these folders, for example `docker`.

#### Scenario: inflexa is in ~/.local/bin but not in the PATH
- **WHEN** `~/.local/bin/inflexa` exists and the `PATH` does not contain `~/.local/bin`
- **THEN** the app runs `~/.local/bin/inflexa gui`
- **AND** the app does not run the installer

#### Scenario: The first folder wins
- **WHEN** `inflexa` exists in `~/.local/bin` and in `/opt/homebrew/bin`
- **THEN** the app runs the one in `~/.local/bin`

### Requirement: The app shows a progress window until Inflexa Pro opens

The app SHALL show a window that says that Inflexa Pro starts, from the start of the app until `inflexa gui` ends or a step fails. The window SHALL have one button, Hide, which closes only the window. The install and the start continue after Hide.

#### Scenario: The window closes when inflexa gui ends
- **WHEN** `inflexa gui` exits 0
- **THEN** the app closes the progress window and exits 0

#### Scenario: The window closes before an error dialog
- **WHEN** a step fails
- **THEN** the app closes the progress window before it shows the error dialog

#### Scenario: The person pushes Hide
- **WHEN** the person pushes Hide while the install runs
- **THEN** the install continues, and the app runs `inflexa gui` after it

### Requirement: The app installs a missing inflexa

When the app finds no `inflexa`, it SHALL run the `install.sh` that the release put in the app. After the install, the app SHALL find `inflexa` again with the same folders and run `inflexa gui`.

#### Scenario: First open on a Mac without inflexa
- **WHEN** no folder holds `inflexa`
- **THEN** the app runs its `install.sh`
- **AND** the app runs `inflexa gui` with the `inflexa` that the install put in `~/.local/bin`

### Requirement: A failed step shows its error output

When a step fails, the app SHALL show a dialog with the name of the step and, when the step has output, the last 20 lines of that output, cut to the last 4 KiB. Then it SHALL exit with a status that is not 0. The steps are the start, which makes a temporary file for the output, the install, the second search for `inflexa` after the install, and `inflexa gui`. The app SHALL give the output to the dialog as data, never as script text.

#### Scenario: The app cannot make a temporary file
- **WHEN** the app cannot make the temporary file for the output
- **THEN** the app shows a dialog for the start step that says that the app cannot make a temporary file, with no output
- **AND** the app does not look for `inflexa`

#### Scenario: The install fails
- **WHEN** `install.sh` exits with a status that is not 0
- **THEN** the app shows a dialog with the output of `install.sh`
- **AND** the app does not run `inflexa gui`

#### Scenario: The install succeeds but no inflexa is found
- **WHEN** `install.sh` exits 0 and no folder holds `inflexa`
- **THEN** the app shows a dialog that says that the install put no `inflexa` in the folders

#### Scenario: inflexa gui fails
- **WHEN** `inflexa gui` exits with a status that is not 0
- **THEN** the app shows a dialog with the output of `inflexa gui`

#### Scenario: The output is very long
- **WHEN** the error output holds a line of some MiB
- **THEN** the dialog shows the message of the step and the last 4 KiB of the output

#### Scenario: The output holds bytes that are not UTF-8
- **WHEN** the error output holds bytes that are not valid UTF-8
- **THEN** the dialog shows the output without those bytes

#### Scenario: The output holds quotes
- **WHEN** the error output holds `"` and AppleScript text
- **THEN** the dialog shows the text as it is, and no part of it runs as AppleScript

### Requirement: Each release attaches the app

The release workflow SHALL build the app from the Swift package, copy the `install.sh` of the release commit into the app, put the app and a link to `/Applications` in `Inflexa-Pro-macOS.dmg`, and attach the DMG to the release. The DMG SHALL be in `SHA256SUMS` and in the provenance attestation of the release.

#### Scenario: A release contains the launcher asset
- **WHEN** the release workflow publishes a release
- **THEN** the release has the asset `Inflexa-Pro-macOS.dmg`
- **AND** `SHA256SUMS` has a line for `Inflexa-Pro-macOS.dmg`

#### Scenario: The person installs the app from the DMG
- **WHEN** the person opens `Inflexa-Pro-macOS.dmg`
- **THEN** the volume shows `Inflexa Pro.app` and a link to Applications
- **AND** the app that the person drags to Applications opens from there

### Requirement: The app and the DMG volume show the Inflexa icon

The app SHALL name `AppIcon` in `CFBundleIconFile` and hold `Contents/Resources/AppIcon.icns`, made from the full square of the official Inflexa mark. The volume of `Inflexa-Pro-macOS.dmg` SHALL hold `.VolumeIcon.icns`, made from the mark on a rounded rectangle, and its root folder SHALL have the custom-icon flag in `com.apple.FinderInfo`.

#### Scenario: The app bundle names an icon that exists
- **WHEN** a person reads `Info.plist` of the app
- **THEN** `CFBundleIconFile` is `AppIcon`
- **AND** `Contents/Resources/AppIcon.icns` exists in the app

#### Scenario: Finder shows the icon of the mounted DMG
- **WHEN** the person opens `Inflexa-Pro-macOS.dmg`
- **THEN** the volume root holds `.VolumeIcon.icns`
- **AND** the root folder has the custom-icon flag, thus Finder shows the Inflexa icon for the volume

### Requirement: The app is a native executable

The main executable of the app SHALL be a universal Mach-O binary for arm64 and x86_64, for macOS 13 and later. The app SHALL show its progress window and its error dialog with AppKit, and SHALL NOT run `osascript`. `install.sh` SHALL be a resource of the app, not an executable in `Contents/MacOS`.

#### Scenario: The release builds a universal app
- **WHEN** the release workflow builds the app
- **THEN** `lipo -archs` of `Contents/MacOS/inflexa-pro` gives `x86_64 arm64`
- **AND** `Info.plist` has `LSMinimumSystemVersion` 13.0

### Requirement: The release signs and notarizes the app when the signing secrets exist

With the five signing secrets, in a run of a version that has no tag and in each dispatch, the release workflow SHALL sign the app with the Developer ID, the hardened runtime, and a secure timestamp, notarize and staple the app, then sign, notarize, and staple the DMG. Gatekeeper SHALL accept the app and the DMG as notarized before the workflow uploads the DMG. On a push of a version that already has a tag, the workflow releases nothing, and it SHALL sign the app ad hoc and skip the notary service. Without the secrets, the workflow SHALL sign the app ad hoc with the hardened runtime and skip the notary service. With only some of the secrets, the workflow SHALL fail.

#### Scenario: A release with the secrets
- **WHEN** the five signing secrets exist, and the version has no tag or a person dispatches the workflow
- **THEN** `spctl` reports `source=Notarized Developer ID` for the app and for the DMG
- **AND** `stapler validate` passes for the app and for the DMG

#### Scenario: A push of a released version
- **WHEN** the five signing secrets exist and a push runs the workflow for a version that already has a tag
- **THEN** the workflow signs the app ad hoc and skips the notary service

#### Scenario: A release without the secrets
- **WHEN** no signing secret exists
- **THEN** the workflow signs the app ad hoc with the hardened runtime, and the DMG builds

#### Scenario: Some secrets are missing
- **WHEN** only some of the five signing secrets exist
- **THEN** the workflow fails and names the count of secrets that it found

### Requirement: The app upgrades an inflexa that has no gui command

When `inflexa gui` fails, the app SHALL read `inflexa --help`. When the help lists no `gui` command, the app SHALL run `inflexa upgrade` once and then `inflexa gui` again, with the same `inflexa`. The app SHALL NOT run `inflexa upgrade` on another path, and SHALL NOT run a package manager itself. When the second `inflexa gui` fails, the dialog SHALL show the output of that `inflexa gui`, then the output of `inflexa upgrade`. When the help lists `gui`, or cannot be read whole (64 KiB or more), the dialog SHALL show the output of the first `inflexa gui` and the app SHALL NOT upgrade.

#### Scenario: A current inflexa
- **WHEN** a folder holds an `inflexa` with a `gui` command and `inflexa gui` exits 0
- **THEN** the app runs only `inflexa gui`, and not `inflexa --help` or `inflexa upgrade`

#### Scenario: An old inflexa that the upgrade fixes
- **WHEN** `inflexa gui` fails, the help lists no `gui`, and `inflexa upgrade` replaces the binary with one that has `gui`
- **THEN** the app runs `inflexa upgrade`, then `inflexa gui` again, and exits 0

#### Scenario: An old Homebrew inflexa
- **WHEN** `inflexa gui` fails, the help lists no `gui`, and `inflexa upgrade` prints `brew upgrade inflexa`
- **THEN** the app does not run `brew`
- **AND** the dialog of the open step shows the output of `inflexa gui`, then the output of `inflexa upgrade` with `brew upgrade inflexa`

#### Scenario: A current inflexa whose gui fails
- **WHEN** `inflexa gui` fails and the help lists `gui`
- **THEN** the app does not run `inflexa upgrade`
- **AND** the dialog shows the output of `inflexa gui`

### Requirement: The dialog shows no terminal escape sequences

The text of an error dialog SHALL NOT hold terminal escape sequences of the output of a step.

#### Scenario: The output holds escape sequences
- **WHEN** the output of a failed step holds color or cursor escape sequences
- **THEN** the dialog shows the text without them

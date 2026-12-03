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

The release workflow SHALL copy the `install.sh` of the release commit into the app, put the app and a link to `/Applications` in `Inflexa-Pro-macOS.dmg`, and attach the DMG to the release. The script SHALL keep its executable bit. The DMG SHALL be in `SHA256SUMS` and in the provenance attestation of the release.

#### Scenario: A release contains the launcher asset
- **WHEN** the release workflow publishes a release
- **THEN** the release has the asset `Inflexa-Pro-macOS.dmg`
- **AND** `SHA256SUMS` has a line for `Inflexa-Pro-macOS.dmg`

#### Scenario: The person installs the app from the DMG
- **WHEN** the person opens `Inflexa-Pro-macOS.dmg`
- **THEN** the volume shows `Inflexa Pro.app` and a link to Applications
- **AND** the app that the person drags to Applications opens from there

# macos-launcher Specification

## Purpose
The Inflexa Pro app for macOS: one click finds or installs `inflexa`, then opens Inflexa Pro in the browser through `inflexa gui`. Each release ships the app in a DMG asset.

## Requirements

### Requirement: The app finds inflexa without the PATH of the shell

The app SHALL read the `PATH` of the login shell of the user, with a time limit of 5 s, and keep only its absolute entries. The app SHALL look for `inflexa` in that `PATH`, then in `~/.local/bin`, then in `/opt/homebrew/bin`, then in `/usr/local/bin`, then in the `PATH` that macOS gives the app. The app SHALL run each child with this search `PATH` and with `INFLEXA_NO_UPDATE_NOTIFIER=1`, so that a child makes no network call for the release notice, and so that the server that `inflexa gui` starts finds the tools in these folders, for example `docker`.

#### Scenario: inflexa is in a Homebrew prefix that is not standard
- **WHEN** the login shell puts `~/homebrew/bin` in its `PATH` and `~/homebrew/bin/inflexa` exists
- **THEN** the app runs `~/homebrew/bin/inflexa gui`
- **AND** the app does not run the installer

#### Scenario: The output of a profile script
- **WHEN** a profile script of the login shell prints text before the `PATH`
- **THEN** the app reads the `PATH` without that text

#### Scenario: A relative entry in the login PATH
- **WHEN** the `PATH` of the login shell holds `bin`, an empty entry, and `/opt/tools/bin`
- **THEN** the search `PATH` of the app holds `/opt/tools/bin` and not `bin` or the empty entry

#### Scenario: A child reads no release
- **WHEN** the app runs `inflexa --version`
- **THEN** the environment of the child holds `INFLEXA_NO_UPDATE_NOTIFIER=1`

#### Scenario: The login shell hangs
- **WHEN** the login shell does not end within 5 s
- **THEN** the app sends SIGTERM to the shell and searches the fixed folders and the inherited `PATH`

#### Scenario: inflexa is in ~/.local/bin but not in the PATH
- **WHEN** `~/.local/bin/inflexa` exists and no `PATH` contains `~/.local/bin`
- **THEN** the app runs `~/.local/bin/inflexa gui`
- **AND** the app does not run the installer

#### Scenario: The first folder wins
- **WHEN** `inflexa` exists in `~/.local/bin` and in `/opt/homebrew/bin`, and in no folder of the login `PATH`
- **THEN** the app runs the one in `~/.local/bin`

#### Scenario: The login PATH wins over the fixed folders
- **WHEN** `inflexa` exists in a folder of the login `PATH` and in `~/.local/bin`
- **THEN** the app runs the one of the login `PATH`

### Requirement: The app shows a progress window until Inflexa Pro opens

The app SHALL show a window from the start of the app until `inflexa gui` ends or a step fails, and again from a Quit until the app ends. While a step runs, the window SHALL show the name of the step and the last line of its output, without terminal escape sequences, at an interval of 250 ms or less. The window SHALL have one button, Hide, which closes only the window. The steps continue after Hide.

#### Scenario: The window shows the current step
- **WHEN** a step runs and its output ends with a progress line
- **THEN** the window shows the name of the step and that progress line

#### Scenario: A progress bar redraws its line
- **WHEN** the output of a step redraws a line with a carriage return
- **THEN** the window shows the last state of that line

#### Scenario: The window closes when inflexa gui ends
- **WHEN** `inflexa gui` exits 0
- **THEN** the app closes the progress window and stays open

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

When a step fails, the app SHALL show a dialog with the name of the step and, when the step has output, the last 20 lines of that output, cut to the last 4 KiB. After a failed step of the start or of the first `inflexa gui`, it SHALL exit with a status that is not 0. After a failed `inflexa gui` of a click, the app SHALL stay open. After a failed stop, the app SHALL end. After a Quit, a failed start or a failed `inflexa gui` SHALL show no dialog, and the app SHALL end after the stop of the Quit. The steps are the start, the install, the second search for `inflexa` after the install, `inflexa gui`, and the stop. The app SHALL give the output to the dialog as data, never as script text.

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

#### Scenario: The upgrade fails and the open fails
- **WHEN** the upgrade exits with a status that is not 0, and then `inflexa gui` fails
- **THEN** the app shows a dialog with the output of `inflexa gui`, then the output of the upgrade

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

The app SHALL name `AppIcon` in `CFBundleIconFile` and in `CFBundleIconName`, and hold `Contents/Resources/AppIcon.icns` and `Contents/Resources/Assets.car`. The release SHALL compile `Assets.car` with `actool` from the Icon Composer source `launcher/macos/AppIcon.icon`, before the tests of the launcher. The source SHALL be the official Inflexa mark as one layer on a white fill, with the glass of the layer and the specular highlight, the shadow, and the translucency of its group turned off. macOS 26 and later show the mark of `Assets.car` without glass in the system icon shape. macOS 13 to 15 show the bitmaps of `Assets.car`, which SHALL have the rounded shape and the margin of the macOS 11 icon grid: an 824/1024 rounded rectangle in the middle, with transparent corners and margin, and at most a drop shadow there. The volume of `Inflexa-Pro-macOS.dmg` SHALL hold `.VolumeIcon.icns`, and its root folder SHALL have the custom-icon flag in `com.apple.FinderInfo`. Each of the two `.icns` files SHALL be the official Inflexa mark on the same rounded rectangle, with transparent corners and margin. Each entry of the two `.icns` files SHALL be a PNG. The files SHALL NOT hold the 1x 16 px entry `ic04` or the 1x 32 px entry `ic05`.

#### Scenario: The app bundle names an icon that exists
- **WHEN** a person reads `Info.plist` of the app
- **THEN** `CFBundleIconFile` is `AppIcon`
- **AND** `Contents/Resources/AppIcon.icns` exists in the app

#### Scenario: The app bundle names the asset catalog
- **WHEN** a person reads `Info.plist` of the app
- **THEN** `CFBundleIconName` is `AppIcon`

#### Scenario: The release compiles the catalog from the source
- **WHEN** the release builds the app
- **THEN** it compiles `AppIcon.icon` into `Contents/Resources/Assets.car` before the tests of the launcher
- **AND** the check of the DMG finds `Assets.car` in the app

#### Scenario: The source and the catalog have no glass
- **WHEN** a test reads `AppIcon.icon/icon.json`
- **THEN** the mark layer has `glass` false, and its group has `specular` false, the shadow `none`, and the translucency off, with no setting for one appearance
- **AND** no layer of the compiled `Assets.car` has lighting effects or a specular highlight

#### Scenario: Finder shows the icon of the mounted DMG
- **WHEN** the person opens `Inflexa-Pro-macOS.dmg`
- **THEN** the volume root holds `.VolumeIcon.icns`
- **AND** the root folder has the custom-icon flag, thus Finder shows the Inflexa icon for the volume

#### Scenario: The icons hold only PNG entries
- **WHEN** a test reads the table of contents of `AppIcon.icns` and of `VolumeIcon.icns`
- **THEN** each image entry starts with the PNG signature
- **AND** no entry has the type `ic04` or `ic05`

#### Scenario: Each image entry has the rounded shape and the margin
- **WHEN** a test decodes each image entry of `AppIcon.icns` and of `VolumeIcon.icns`
- **THEN** the pixels of the corners and of the margin are transparent
- **AND** the pixels inside the rounded rectangle are opaque

#### Scenario: Each representation of the AppIcon image of the catalog has the rounded shape and the margin
- **WHEN** a test loads the `AppIcon` image of a bundle that holds only `Info.plist` and the compiled `Assets.car` of the app
- **THEN** the pixels of the corners and of the margin of each bitmap hold at most a drop shadow
- **AND** the pixels inside the rounded rectangle are opaque

#### Scenario: The Dock shows the shape of the other apps
- **WHEN** the person opens the app on macOS 14 or on macOS 26 and later
- **THEN** the Dock and Finder show the icon in the rounded shape and at the size of the other apps
- **AND** on macOS 26 and later the mark has no glass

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

### Requirement: The dialog shows no terminal escape sequences

The text of an error dialog SHALL NOT hold terminal escape sequences of the output of a step.

#### Scenario: The output holds escape sequences
- **WHEN** the output of a failed step holds color or cursor escape sequences
- **THEN** the dialog shows the text without them

### Requirement: The app upgrades an inflexa that is lower than the app

After it finds `inflexa`, the app SHALL compare the stdout of `inflexa --version`, read within 10 s, with the version of the app by SemVer 2.0.0 precedence. Only when the found version is lower SHALL the app upgrade it. For a Homebrew install, the app SHALL run `brew upgrade inflexa-ai/tap/inflexa` with the `brew` of the prefix of that install. For an install of `install.sh`, it SHALL run `inflexa upgrade`. For an npm install in the global folder `<prefix>/lib/node_modules`, it SHALL run `npm install --global --prefix <prefix> @inflexa-ai/inflexa@latest` with the `npm` of the search PATH. The app SHALL wait at most 900 s for the upgrade, and for the install of a missing `inflexa`. A failed upgrade SHALL NOT stop the open of the installed `inflexa`.

#### Scenario: An older Homebrew inflexa
- **GIVEN** the app is 0.28.0, and `<prefix>/bin/inflexa` links to `<prefix>/Cellar/inflexa/0.24.0/bin/inflexa`
- **WHEN** the app opens
- **THEN** the app runs `<prefix>/bin/brew upgrade inflexa-ai/tap/inflexa`, then `inflexa gui`
- **AND** the app does not run the installer

#### Scenario: An older inflexa of install.sh
- **GIVEN** the app is 0.28.0, and `~/.local/bin/inflexa --version` prints `0.27.0`
- **WHEN** the app opens
- **THEN** the app runs `inflexa upgrade`, then `inflexa gui`

#### Scenario: A newer or equal inflexa
- **WHEN** `inflexa --version` prints a version that is equal to or higher than the version of the app
- **THEN** the app runs `inflexa gui` and no upgrade

#### Scenario: A pre-release of the app version
- **GIVEN** the app is 0.28.0, and `inflexa --version` prints `0.28.0-rc.1`
- **WHEN** the app opens
- **THEN** the app upgrades `inflexa`

#### Scenario: A version that is not SemVer
- **WHEN** the version of the app or the output of `inflexa --version` is not a valid SemVer 2.0.0 version, for example `1.0`
- **THEN** the app runs `inflexa gui` and no upgrade

#### Scenario: The version read fails
- **WHEN** `inflexa --version` exits with a status that is not 0, or does not end within 10 s
- **THEN** the app runs `inflexa gui` and no upgrade

#### Scenario: The upgrade fails
- **WHEN** the upgrade exits with a status that is not 0
- **THEN** the app runs `inflexa gui` with the installed `inflexa`

#### Scenario: An older npm inflexa
- **GIVEN** the app is 0.28.0, and `<prefix>/bin/inflexa` resolves into `<prefix>/lib/node_modules/@inflexa-ai/inflexa/` with version `0.27.0`
- **WHEN** the app opens
- **THEN** the app runs `npm install --global --prefix <prefix> @inflexa-ai/inflexa@latest` with the `npm` of the search PATH, then `inflexa gui`

#### Scenario: An npm inflexa outside the global folder
- **WHEN** the found `inflexa` resolves into `node_modules/@inflexa-ai/` with no `lib` folder before `node_modules`, and its version is lower
- **THEN** the app runs no upgrade and runs `inflexa gui`

### Requirement: The app owns the server while it runs

After `inflexa gui` exits 0, the app SHALL stay open. A click on the Dock icon of the app SHALL run `inflexa gui` again, which opens a new tab. Quit SHALL run `inflexa server stop --drain`, then `inflexa down`, then end the app. The app SHALL run the start, each click, and Quit one after the other, never at the same time. When a Quit comes before the open of the start, the app SHALL NOT run `inflexa gui`. When the first `inflexa gui` fails, the app SHALL run the stop before it ends. The app SHALL wait at most 180 s for each command of the stop, and at most 300 s for each `inflexa gui`. After the limit of each child (the login shell, `inflexa --version`, the install, the upgrade, `inflexa gui`, and each command of the stop), the app SHALL send SIGTERM to the child. When the child still runs 2 s later, the app SHALL send SIGKILL to it, and continue at most 2 s after the SIGKILL. The app SHALL send a signal only to a child whose exit status it did not collect yet, so that no signal reaches a different process that got the pid of an ended child.

#### Scenario: A click opens a tab
- **GIVEN** the app runs after `inflexa gui` exited 0
- **WHEN** the person clicks the Dock icon of the app
- **THEN** the app runs `inflexa gui` again

#### Scenario: Quit stops the server and the containers
- **WHEN** the person quits the app
- **THEN** the app runs `inflexa server stop --drain`, then `inflexa down`, and then ends

#### Scenario: Quit while the start runs
- **WHEN** the person quits the app while the install runs
- **THEN** the app runs no `inflexa gui`, and it ends after the install, `inflexa server stop --drain`, and `inflexa down`

#### Scenario: The first open fails
- **WHEN** the first `inflexa gui` exits with a status that is not 0
- **THEN** the app runs `inflexa server stop --drain` and `inflexa down`, shows the dialog of the open step, and ends
- **AND** when that stop fails, the dialog of the open step also shows the output of the stop

#### Scenario: A click before the first open
- **WHEN** the person clicks the Dock icon while the start runs
- **THEN** the app shows its window and runs no `inflexa gui` for the click

#### Scenario: inflexa gui hangs
- **WHEN** `inflexa gui` does not end within 300 s
- **THEN** the app sends SIGTERM to the command and shows a dialog for the open step

#### Scenario: A click fails after a Quit
- **WHEN** the person quits the app while the `inflexa gui` of a click runs, and it fails
- **THEN** the app shows no dialog of the open, runs the stop, and ends

#### Scenario: The start fails after a Quit
- **WHEN** the person quits the app while the install runs, and the install fails
- **THEN** the app shows no dialog of the install, runs no stop, and ends

#### Scenario: The first open fails after a Quit
- **WHEN** the person quits the app while the first `inflexa gui` runs, and it fails
- **THEN** the app shows no dialog of the open, runs `inflexa server stop --drain` and `inflexa down` one time, and ends

#### Scenario: A Quit during the stop after a failed first open
- **WHEN** the first `inflexa gui` fails, and the person quits the app while the stop after it runs
- **THEN** the app shows no dialog of the open, runs no second stop, and ends
- **AND** the app shows the dialog of the stop when that stop fails

#### Scenario: A child ignores SIGTERM
- **WHEN** `inflexa gui` does not end within 300 s, and it ignores SIGTERM
- **THEN** the app sends SIGTERM to the command, then SIGKILL 2 s later, and shows a dialog for the open step
- **AND** the command ended before the dialog shows

#### Scenario: A child stops
- **WHEN** `inflexa gui` stops itself, ignores SIGTERM, and does not end within 300 s
- **THEN** the app sends SIGTERM to the command, then SIGKILL 2 s later, and shows a dialog for the open step
- **AND** the command ended before the dialog shows

#### Scenario: A child ends at its limit
- **WHEN** a child ends at the moment of its limit
- **THEN** the app sends no signal to the pid of that child after it collects the exit status of the child

#### Scenario: A second Quit during the stop
- **WHEN** the person quits the app, and quits it again while `inflexa server stop --drain` runs
- **THEN** the app runs no second stop, and it ends after the first stop

#### Scenario: The stop hangs
- **WHEN** `inflexa server stop --drain` does not end within 180 s
- **THEN** the app sends SIGTERM to the command, shows a dialog for the stop step, and ends

#### Scenario: The stop fails
- **WHEN** `inflexa server stop --drain` exits with a status that is not 0
- **THEN** the app shows a dialog for the stop step with its output, does not run `inflexa down`, and ends

#### Scenario: inflexa down fails
- **WHEN** `inflexa down` exits with a status that is not 0
- **THEN** the app shows a dialog for the stop step with its output, and ends

### Requirement: The app puts back the previous binary

After it finds `inflexa`, the app SHALL run `inflexa --version` once, within 10 s, when `<binary>.prev` exists beside the binary with its links resolved, or when the app version is SemVer. When the run fails, and `<binary>.prev` exists, the app SHALL run `<binary>.prev --version`. A run fails when it exits with a status that is not 0, when a signal ends it, or when it does not start. A run past its limit SHALL NOT count as a failure, because the first run of a new binary can be slow. When that run succeeds, the app SHALL rename `<binary>.prev` to `<binary>`, run no upgrade in this open, and continue the open. When the rename fails, the error dialog of a failed open SHALL give the reason.

#### Scenario: A new binary that does not run

- **GIVEN** `~/.local/bin/inflexa --version` exits with 1, and `~/.local/bin/inflexa.prev --version` prints `0.29.5`
- **WHEN** the app opens
- **THEN** `~/.local/bin/inflexa` is the binary of `0.29.5`, no `.prev` stays, and the app runs `inflexa gui`

#### Scenario: A previous binary that does not run either

- **GIVEN** `inflexa --version` and `inflexa.prev --version` each exit with 1
- **WHEN** the app opens
- **THEN** the app changes no file, and runs `inflexa gui`

#### Scenario: A binary that runs

- **GIVEN** `inflexa --version` prints `0.29.6`, and `inflexa.prev` exists
- **WHEN** the app opens
- **THEN** the app keeps both files

#### Scenario: A first run past the limit

- **GIVEN** `inflexa --version` runs past 10 s, and `inflexa.prev` exists
- **WHEN** the app opens
- **THEN** the app keeps both files, runs no `inflexa.prev --version`, and runs `inflexa gui`

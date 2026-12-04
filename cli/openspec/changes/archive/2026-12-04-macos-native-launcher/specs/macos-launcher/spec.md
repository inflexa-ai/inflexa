## ADDED Requirements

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

## MODIFIED Requirements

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

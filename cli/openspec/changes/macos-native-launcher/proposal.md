# Proposal

## Why

The macOS app of #941 has two problems (#961):

- Finder shows a blank icon for `Inflexa Pro.app` and for the volume of `Inflexa-Pro-macOS.dmg`.
- macOS shows "Inflexa Pro Not Opened", and the person must go to System Settings. Only an app with a Developer ID signature and an Apple notarization ticket gets the dialog "Inflexa Pro is an app downloaded from the Internet. Are you sure you want to open it?" with an Open button.

The maintainers enroll in the Apple Developer Program (decision C52). Apple documentation and Apple Developer Technical Support say not to use a shell script as the main executable of an app. Thus a native launcher replaces the bash script, and the release signs and notarizes it.

## What Changes

- The app gets `Contents/Resources/AppIcon.icns`, made from the official 1024 px "inf" mark, and `CFBundleIconFile` in its `Info.plist`.
- The DMG volume gets `.VolumeIcon.icns` and the custom-icon flag on its root folder.
- **BREAKING for the source tree**: the bash script `Contents/MacOS/inflexa-pro` goes. A Swift package in `cli/launcher/macos/` holds the launcher: the logic (no UI), the AppKit app, and its tests. The behavior of the spec does not change.
- The progress window and the error dialog are AppKit. The app runs no `osascript`.
- The `launcher` job of `release.yml` tests the package, builds a universal binary (arm64 and x86_64) for macOS 13 and later, and signs the app with the hardened runtime.
- With the five signing secrets, the job signs with the Developer ID, notarizes and staples the app, then signs, notarizes, and staples the DMG. Without them, it signs ad hoc and skips the notary service. With only some of them, it fails.

## Capabilities

### New Capabilities

### Modified Capabilities
- `macos-launcher`: the app is a native executable with the Inflexa icon, and the release signs and notarizes it when the signing secrets exist.

## Impact

- `cli/launcher/macos/`: `Package.swift`, `Sources/`, `Tests/`, `notarize.sh`, `VolumeIcon.icns`, and the app folder without `Contents/MacOS/`.
- `cli/src/client/commands/test/macos_launcher.test.ts`: only the test of the app bundle stays. The Swift tests take the place of the bash tests.
- `.github/workflows/release.yml`: the `launcher` job.
- Repository secrets that the maintainers add: `MACOS_DEVELOPER_ID_P12`, `MACOS_DEVELOPER_ID_P12_PASSWORD`, `NOTARY_API_KEY_P8`, `NOTARY_API_KEY_ID`, `NOTARY_API_ISSUER_ID`.
- No new dependency. The Swift package uses only the macOS SDK. No change to the code of the CLI.

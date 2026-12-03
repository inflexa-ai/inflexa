## 1. Icons

- [x] 1.1 Add `AppIcon.icns` (full square of the mark) to the app and `CFBundleIconFile` to `Info.plist`
- [x] 1.2 Add `cli/launcher/macos/VolumeIcon.icns` (the mark on a rounded rectangle)
- [x] 1.3 Copy `VolumeIcon.icns` to the stage as `.VolumeIcon.icns`. Build the DMG as `UDRW`, set the custom-icon flag on the mounted volume, convert to `UDZO`, with one retry function for "Resource busy"

## 2. Native launcher

- [x] 2.1 Add the Swift package `cli/launcher/macos` with `LauncherCore`, `InflexaPro`, and `LauncherCoreTests`, for macOS 13
- [x] 2.2 Move the logic of the bash script to `LauncherCore`, and the progress window and the error dialog to AppKit
- [x] 2.3 Delete the bash script, and add `LSMinimumSystemVersion`, `NSHighResolutionCapable`, and `NSPrincipalClass` to `Info.plist`
- [x] 2.4 Move the scenarios of the bash tests to Swift tests, and keep the test of the app bundle in `macos_launcher.test.ts`

## 3. Release job

- [x] 3.1 Test the package, build a universal binary, put it and `install.sh` in the app, and set the version from `cli/package.json`
- [x] 3.2 Find the five signing secrets: none signs ad hoc, all sign with the Developer ID, some fail the job
- [x] 3.3 Sign with the hardened runtime and a timestamp, notarize and staple the app, then sign, notarize, and staple the DMG
- [x] 3.4 Check the DMG: architectures, signature, icons, flag, and with the secrets the Gatekeeper result
- [x] 3.5 Run the job on the branch without the secrets, and take screenshots of the progress window and the error dialog with a fake `inflexa`

## 4. After the secrets exist

- [ ] 4.1 Dispatch the workflow on a commit with a released version, and wait for "Accepted" of the first submissions
- [ ] 4.2 Run the job with the secrets, and open a browser download of the DMG on a Mac
- [ ] 4.3 Change the macOS part of the README to the notarized app

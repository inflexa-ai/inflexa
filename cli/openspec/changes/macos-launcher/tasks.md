## 1. The app

- [x] 1.1 Add `cli/launcher/macos/Inflexa Pro.app/Contents/Info.plist` with the bundle name, the identifier `ai.inflexa.pro-launcher`, and the executable `inflexa-pro`.
- [x] 1.2 Add the executable script `cli/launcher/macos/Inflexa Pro.app/Contents/MacOS/inflexa-pro`: find, install, run `inflexa gui` with a progress window, and show a dialog on a failure.

## 2. The release

- [x] 2.1 In `.github/workflows/release.yml`, build `Inflexa-Pro-macOS.dmg` on a macOS job, with the `install.sh` of the commit in `Contents/Resources/` and a link to Applications. The release job downloads it into `cli/dist`.
- [x] 2.2 Add the DMG to `SHA256SUMS`, to the provenance attestation, and to the release assets.
- [x] 2.3 Run `actionlint` on the release workflow.

## 3. Tests

- [x] 3.1 Tests of the spec scenarios that source the script with fake dialogs, a fake `install.sh`, and a fake `inflexa` (Hipp).
- [x] 3.2 A scripted run on this Mac: build the DMG, mount it, copy the app to Applications, open it with a fake `inflexa` that fails, and see the dialog.

## 4. Docs

- [x] 4.1 Tell the reader of the install section of `README.md` about the app and Open Anyway.

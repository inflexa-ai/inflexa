# Tasks

## 1. The rounded `.icns`

- [x] 1.1 Add the scenario "Each image entry has the rounded shape and the margin" to `launcher/macos/Tests/LauncherCoreTests/IconTests.swift`. Done when: `swift test --package-path launcher/macos` fails for `AppIcon.icns` (the square) and passes for `VolumeIcon.icns`.
- [x] 1.2 Replace `AppIcon.icns` with the bytes of `VolumeIcon.icns`. Done when: the Swift tests pass.

## 2. The favicon

- [x] 2.1 Set `FAVICON_PNG` in `src/server/routes/gui.ts` to the new `ic12` entry. Done when: `bun run test src/server/routes/test/gui.test.ts` passes, and its test of the `ic12` bytes failed before the change.

## 3. The asset catalog

- [x] 3.1 Add the scenario "The app bundle names the asset catalog" to `src/client/commands/test/macos_launcher.test.ts`. Done when: it fails without `CFBundleIconName`.
- [x] 3.2 Add `launcher/macos/AppIcon.icon` and `launcher/macos/compile-icon.sh`, and add `CFBundleIconName` to `Info.plist`. Done when: the bun test passes, and the script stops for a broken `icon.json`.
- [x] 3.3 Add the scenarios "Each representation of the AppIcon image of the catalog has the rounded shape and the margin" and "The source and the catalog have no glass" to `IconTests.swift` and `macos_launcher.test.ts`. Done when: they pass, and they fail without `Assets.car`, with a catalog of square bitmaps, and with the glass on.
- [x] 3.4 In `.github/workflows/release.yml`, run `compile-icon.sh` before the tests of the launcher, and add `test -f "$app/Contents/Resources/Assets.car"` to the check of the DMG.

## 4. The proof on real machines

- [x] 4.1 Build the app as the release does, and open it on macOS 26 or later. Done when: a screenshot shows the Dock and Finder with the icon in the shape and at the size of the other apps, and the mark has no glass.
- [x] 4.2 Give the user the build for macOS 14. Done when: the screenshot of the user shows the Dock with the rounded icon.

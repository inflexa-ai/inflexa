# Proposal

## Why

On macOS 14.6.1 the Dock shows the Inflexa Pro app as a white square with sharp corners, while the other apps have the rounded shape (issue #990). `AppIcon.icns` is the full square of the mark. macOS 26 masks a full square to its squircle, but macOS 14 and macOS 15 show an `.icns` as it is. A rounded `.icns` alone fixes the shape, but macOS 26 then adds its glass to the mark, and the user does not want that look.

## What Changes

- `launcher/macos/AppIcon.icon` is the new Icon Composer source: the "inf" mark of the official logo as one SVG layer on a white fill, with the glass of the mark turned off.
- The release compiles that source with `actool` into `Contents/Resources/Assets.car` (`launcher/macos/compile-icon.sh`), and `Info.plist` names it in `CFBundleIconName`. macOS 26 and later show the mark flat in the system icon shape. macOS 13 to 15 show the bitmaps of the catalog, which actool renders in the rounded shape of the macOS 11 grid.
- `AppIcon.icns` becomes the mark on a rounded rectangle with the margin of the macOS 11 icon grid, the form of `VolumeIcon.icns`. It stays as the conventional fallback, and the favicon of the server is its `ic12` entry.
- The release check of the DMG makes sure that the app holds `Assets.car`.
- Tests: the plist key and the glass fields of the source, the shape of each `.icns` entry, the shape of each bitmap of the catalog, and no glass in the layers of the catalog.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `macos-launcher`: the requirement "The app and the DMG volume show the Inflexa icon" changes from the full square of the mark to the layered icon in `Assets.car` plus the rounded `.icns`.

## Impact

- `launcher/macos/AppIcon.icon/` (new source), `launcher/macos/compile-icon.sh` (new), `AppIcon.icns` (binary), `Info.plist`, `cli/.gitignore`.
- `launcher/macos/Tests/LauncherCoreTests/IconTests.swift`, `src/client/commands/test/macos_launcher.test.ts`.
- `src/server/routes/gui.ts`: the `FAVICON_PNG` constant only.
- `.github/workflows/release.yml`: the compile step before the tests of the launcher, and one line in the check of the DMG.
- No change to `VolumeIcon.icns`.

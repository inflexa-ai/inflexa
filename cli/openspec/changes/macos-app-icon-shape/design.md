# Design

## Context

Before this change, the bundle named one icon, `CFBundleIconFile` = `AppIcon`, and had no asset catalog. The release copies the bundle of the repository with `ditto`, then adds the binary and `install.sh`. The release runner is `macos-26-arm64`, with Xcode 26, and the Swift tests of the launcher run only there.

A probe rendered each candidate through `NSWorkspace.icon(forFile:)`, which uses the same icon service as Finder and the Dock. The probe app was under `~/Applications`, because macOS renders an app under a hidden folder or under `/private/tmp` as a generic document.

| Icon of the bundle | macOS 26.5.1 and 27.2.1 | macOS 13 to 15 |
| --- | --- | --- |
| Full-square `.icns` (the old `AppIcon.icns`) | masked to the squircle, flat mark | a square with sharp corners (issue #990) |
| Rounded `.icns`, 824/1024, transparent margin | the same squircle, with glass and blur on the mark | the rounded shape, as Apple's macOS 11 template |
| `Assets.car` from `AppIcon.icon`, with the glass off, plus the rounded `.icns` | the same squircle, flat mark | the bitmaps of the catalog: the rounded shape with a drop shadow (macOS 14.6.1, screenshot of the user) |

For each form, the rendered squircle spans the same pixels as Calculator.app (99 to 932 of 1024).

## Goals / Non-Goals

**Goals:**
- The correct shape on macOS 13 to 15 and on macOS 26 and later.
- No glass on the mark on macOS 26 and later.

**Non-Goals:**
- A change to `VolumeIcon.icns`, to the DMG, or to the signature of the app.
- A dark or tinted variant made by hand. macOS makes them from the layers, as for each Icon Composer icon.

## Decisions

### The asset catalog for the app, the rounded `.icns` as the fallback

`CFBundleIconName` makes macOS read `Assets.car`. For macOS 26 and later the catalog holds the layers of the icon. For macOS 13 to 15 it holds bitmaps that actool renders in the shape of the macOS 11 grid. `CFBundleIconFile` stays, and `AppIcon.icns` gets the bytes of `VolumeIcon.icns`, the rounded form of the same mark. It is the conventional fallback: `Bundle.image(forResource: "AppIcon")` gives it when the catalog has no image. It is also the source of the favicon.

The user selected the rounded `.icns` on 2026-12-09 (card C93). The user then asked for a fix of the glass on macOS 26, and this change adds the catalog (card C104).

Alternatives:
- The rounded `.icns` only. Correct shape on each version, but macOS 26 adds glass and blur to the mark.
- The `AppIcon.icns` that actool writes. It holds only the `ic13`, `ic11`, `ic07`, and `ic04` entries, and `ic04` is raw ARGB, which macOS 26 decodes with yellow pixels. Thus our `.icns` stays.

### The release compiles the catalog

`launcher/macos/compile-icon.sh` compiles `AppIcon.icon` with actool and copies only `Assets.car` into the bundle. The release runs it before the tests of the launcher. Thus the app ships a catalog that comes from the reviewed source, and the Swift tests read that catalog. The repository holds no compiled catalog, and `.gitignore` names its path.

If actool writes no catalog, the script stops, because the partial plist has no `CFBundleIconName` and the copy finds no file.

The bytes that the release compiles are not the bytes of the proof. actool output is not byte-reproducible, and the runner has Xcode 26, not the Xcode 27.2 of the proof. A recompile with the same Xcode gives the same decoded bitmaps and the same digests of the vector and of the layer groups. The Swift tests make sure that the shipped catalog has the shape and no glass.

Alternative: commit the compiled `Assets.car`. The proof and the release then use the same bytes, but a review cannot read the binary, and no step makes sure that it comes from the source.

### The source

`AppIcon.icon/Assets/mark.svg` holds the glyph paths of "inf" from `resources/inflexa-logo-white-bg.svg`, in its color `#576dea`, on a 1024 canvas at the place of the old square icon. `icon.json` sets a white solid fill, one group with the mark layer, `glass` false on the layer, and `specular` false, `shadow` none, and `translucency` off on the group. Edit it in Icon Composer (Xcode 26 or later), then run `compile-icon.sh` to see it in a local build.

### The tests

- The bun test of each pull request reads `CFBundleIconName` and the glass fields of `icon.json`.
- The Swift test decodes each PNG entry of the two `.icns` files with ImageIO, and reads the alpha at fixed fractions of the side: each corner and each margin are transparent, and points inside the rectangle are opaque. A full square, or a form without the margin, fails.
- A second Swift scenario loads the `AppIcon` image from a temporary bundle that holds only `Info.plist` and `Assets.car`, because `Bundle.image(forResource:)` falls back to `AppIcon.icns` when the catalog has no image. `NSImage` gives the 32, 64, 256, 512, and 1024 px representations. The drop shadow of actool reaches an alpha of about 56 in the margin of the 32 px bitmap, thus the limit there is 128. A full square has 255.
- A third Swift scenario reads `xcrun assetutil --info` of the catalog. No layer can have `LayerHasLightingEffects` or `LayerHasSpecular`.

### The favicon follows the icon

`FAVICON_PNG` in `src/server/routes/gui.ts` is the `ic12` entry of `AppIcon.icns`, and a test makes sure that the bytes are equal. The constant gets the new `ic12` bytes. The mark in a browser tab is smaller by the margin of the grid.

## Risks / Trade-offs

- [The first compile on the release runner happens at the first release after the merge] → If actool fails, the release stops before the tests and before the build of the app.
- [The Swift tests of the catalog run only in the release workflow] → The bun test of each pull request finds a missing plist key or a glass field.
- [Two `.icns` files with the same bytes] → The release copies `VolumeIcon.icns` to the DMG, and the app holds `AppIcon.icns`. A change of one form must change the two. The test reads each of them.

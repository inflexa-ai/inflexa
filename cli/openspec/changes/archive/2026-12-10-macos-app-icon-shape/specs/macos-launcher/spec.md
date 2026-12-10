# Spec Delta

## MODIFIED Requirements

### Requirement: The app and the DMG volume show the Inflexa icon

The app MUST name `AppIcon` in `CFBundleIconFile` and in `CFBundleIconName`, and hold `Contents/Resources/AppIcon.icns` and `Contents/Resources/Assets.car`. The release MUST compile `Assets.car` with `actool` from the Icon Composer source `launcher/macos/AppIcon.icon`, before the tests of the launcher. The source MUST be the official Inflexa mark as one layer on a white fill, with the glass of the layer and the specular highlight, the shadow, and the translucency of its group turned off. macOS 26 and later show the mark of `Assets.car` without glass in the system icon shape. macOS 13 to 15 show the bitmaps of `Assets.car`, which MUST have the rounded shape and the margin of the macOS 11 icon grid: an 824/1024 rounded rectangle in the middle, with transparent corners and margin, and at most a drop shadow there. The volume of `Inflexa-Pro-macOS.dmg` MUST hold `.VolumeIcon.icns`, and its root folder MUST have the custom-icon flag in `com.apple.FinderInfo`. Each of the two `.icns` files MUST be the official Inflexa mark on the same rounded rectangle, with transparent corners and margin. Each entry of the two `.icns` files MUST be a PNG. The files MUST NOT hold the 1x 16 px entry `ic04` or the 1x 32 px entry `ic05`.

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

# Design

## Context

Before this change, the app was a folder in the repository: `Info.plist` and a bash script. The `launcher` job of `release.yml` copied it into a stage folder and ran `hdiutil create -srcfolder`. The icon source is the 1024 px "inf" mark of the web app (`apps/lumen/src/inflexa-favicon.png` in himmel): blue letters on a white square.

## Goals / Non-Goals

Goals:
- Finder, the Dock, and the mounted DMG show the mark.
- A notarization that Apple accepts at the first submission: each Apple requirement and recommendation applies.
- The job stays green before the signing secrets exist.

Non-goals: an Icon Composer file, an asset catalog, a pull-request job for the Swift tests (a separate decision of the maintainers), a Developer ID before the maintainers add the secrets.

## Decisions

### A native launcher in Swift

Apple: "executable code means a Mach-O image. It doesn’t include things like shell scripts [...]. Although you execute a script, it has no place to hold a code signature, so you treat it as a resource." (https://developer.apple.com/documentation/bundleresources/placing-content-in-a-bundle). Apple Developer Technical Support: "It's a really bad idea to use a shell script as the main executable of your app." (https://developer.apple.com/forums/thread/765950).

Swift with AppKit gives the progress window and the error dialog without `osascript`. Thus macOS asks for no Automation permission: "If your product uses a script as its main executable, you’re likely to encounter TCC problems. To resolve these, switch to using a Mach-O executable." (https://developer.apple.com/forums/thread/678819). C has no direct access to AppKit. The Swift runtime is part of macOS 13 and later, thus the app holds one code item and no library.

The package has three targets. `LauncherCore` holds the logic and no UI, thus the tests run it with temporary folders and fake executables. `InflexaPro` holds the AppKit app. `LauncherCoreTests` holds the tests. The logic is the same as the bash script: the same folders, the same messages, the same tail of 20 lines and 4 KiB. The step output goes to a temporary file, not to memory, because a step can write some MiB.

The deployment target is macOS 13, the `minos` of the inflexa binary (`vtool -show-build`). Thus Finder refuses the app on a Mac where inflexa cannot run.

### A universal binary from two builds

`install.sh` installs `inflexa-darwin-x64` on an Intel Mac, thus the app has an x86_64 slice. The job runs `swift build --triple <arch>-apple-macosx13.0` for each architecture and joins the two with `lipo`. `swift build --arch arm64 --arch x86_64` needs the Xcode build system, and the triple builds also work with only the command line tools.

### Signing and notarization

The job obeys Apple's requirements (https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution): a Developer ID certificate, the hardened runtime, a secure timestamp, and no `get-task-allow` entitlement. The launcher uses no JIT and loads no library, thus it has no entitlement. The app has one code item, thus one `codesign` of the bundle signs it, without `--deep` ("Don’t pass the `--deep` option to `codesign` when you sign code", https://developer.apple.com/documentation/xcode/creating-distribution-signed-code-for-the-mac).

The order is inside out:
1. Sign the app.
2. Zip it with `ditto`, notarize the zip, and staple the app.
3. Build the DMG with the stapled app, sign the DMG, notarize it, and staple it.

Apple's packaging page notarizes only the outermost container. The first round is extra, so that the copy of the app in Applications carries its own ticket for an offline first start. `notarize.sh` submits a file with an App Store Connect Team API key, prints the notary log also on success, and fails unless the status is `Accepted`.

The last check of the job asks Gatekeeper: `spctl` must report `source=Notarized Developer ID` for the app and for the DMG.

### The format of the secrets

- `MACOS_DEVELOPER_ID_P12`: the base64 text of the `.p12` export of the Developer ID Application certificate with its private key (`base64 -i cert.p12`).
- `MACOS_DEVELOPER_ID_P12_PASSWORD`: the password of that export.
- `NOTARY_API_KEY_P8`: the text of the `AuthKey_<id>.p8` file, unchanged.
- `NOTARY_API_KEY_ID`: the Key ID of an App Store Connect Team key. `notarize.sh` passes `--issuer`, thus it needs a Team key. With an individual key, the notary service answers 401.
- `NOTARY_API_ISSUER_ID`: the Issuer ID of the team.

### The first submission

Apple DTS reports that requests stay "In Progress" for a long time mostly for "folks who are notarising for the first time", and that "The blockage usually clears itself in a day or two" (https://developer.apple.com/forums/thread/739751). Thus `notarize.sh` submits with `--no-wait`, prints the submission id, and waits for a maximum of 45 minutes. On a timeout, the job fails with the id, and a person follows it with `notarytool info` and does not submit again. A dispatch of the workflow on a commit with a released version runs the full signing path and publishes nothing. Thus the maintainers can do the first submission before a release.

### The job without the secrets

The job counts the five secrets. With none, it signs ad hoc with the hardened runtime and skips the notary service, thus the DMG of a release before the enrollment still builds. With some but not all, it fails, because a half configuration is an error of the maintainers. The certificate goes into a keychain of the job, and an `always()` step deletes it.

### The app icon is the full square, and macOS masks it

The Apple Human Interface Guidelines (https://developer.apple.com/design/human-interface-guidelines/app-icons) say: "For iOS, iPadOS, and macOS icons, provide square layers so the system can apply rounded corners. [...] Providing layers with pre-defined masking negatively impacts specular highlight effects and makes edges look jagged."

A test on macOS 26.5.1 with `NSWorkspace.icon(forFile:)` agreed. The square `AppIcon.icns` shows as a white rounded rectangle with the mark. A pre-shaped rounded rectangle gets the legacy treatment: the system puts it on its own plate and blurs the mark. Thus `AppIcon.icns` holds the source square with no change, at each size of an `.iconset`.

Trade-off: macOS before 26 does not mask a legacy `.icns`. There, the app shows a white square without rounded corners.

Alternative: an asset catalog from an Icon Composer file. It masks on each version, but `actool` needs Xcode in the build and a layered `.icon` source, and the only source is one flat PNG. Rejected. If the maintainers do not accept square corners on macOS 15 and earlier, this alternative is the next step.

### The volume icon has the rounded shape

macOS does not mask a volume icon (tested: the square shows as a hard white square). Thus `VolumeIcon.icns` holds the mark scaled to 824 px on a rounded rectangle with a 185 px radius, at a 100 px inset of the 1024 px canvas. This is the grid of the macOS icon template before macOS 26. The mark itself does not change.

### The flag goes on the mounted volume

Finder shows `.VolumeIcon.icns` only when the root folder of the volume has the custom-icon flag. `hdiutil create -srcfolder` does not copy that flag from the stage folder (tested). Thus the job makes a read-write image (`UDRW`), attaches it, writes `com.apple.FinderInfo` with `xattr` (byte 8 = `0x04`, `kHasCustomIcon`), detaches it, and converts it to `UDZO`. `xattr` is part of macOS. `SetFile` needs the developer tools and its man page marks it as deprecated.

The `hdiutil` steps fail now and then with "Resource busy" on GitHub runners (actions/runner-images#7522). One shell function, `hdi`, tries each `hdiutil` call of the build step again on that error only: `create`, `attach`, `detach`, and `convert`. `create` and `convert` use `-ov`, thus a second try writes over a partial file. A busy `attach` does not mount the volume, thus a second try is safe.

### The icons are committed files

The build does no image work. A new mark means two new files, made one time on a Mac:

1. For `VolumeIcon.icns`, draw the source PNG into a 1024 px transparent canvas, clipped to `NSBezierPath(roundedRect: NSRect(x: 100, y: 100, width: 824, height: 824), xRadius: 185, yRadius: 185)`, with AppKit. For `AppIcon.icns`, use the source PNG as it is.
2. Make an `.iconset` with `sips -z <n> <n>` for 16, 32, 128, 256, and 512 px and their `@2x` sizes.
3. Run `iconutil -c icns <name>.iconset`.

## Risks / Trade-offs

- A detach after an attach can fail with "Resource busy". The retry function covers it.
- The icon on macOS 15 and earlier has square corners.
- Apple does not state the minimum role of the API key for notarytool. If notarytool refuses the key, the role is the cause.
- The first notarized run is the first real test of the secrets. The notary log in the job shows each issue.
- macOS can attribute a permission prompt of `inflexa` to the app, because the app starts it.
- A push of a version that already has a tag signs ad hoc, because it releases nothing. A dispatch always signs with the Developer ID, so that the maintainers can do a test of the signing path before a release.
- Without the secrets, a release ships a DMG with an ad hoc signature. Before this change, the app had no signature. After the secrets exist, a missing secret makes the same silent fallback. A separate change can make the release fail then.
- The three scenarios of the progress window (open while `inflexa gui` runs, closed before the error dialog, Hide) live in AppKit code, and no unit test reaches them. A run of the app with a fake `inflexa` showed the window, then the error dialog after the window closed. Hide is one `orderOut` call.

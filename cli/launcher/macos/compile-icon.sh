#!/bin/bash
# Compiles AppIcon.icon into Contents/Resources/Assets.car of the app. The release runs it before the
# tests of the launcher, thus the app ships a catalog that the tests read and that comes from the
# reviewed source. It needs Xcode 26 or later. If actool says "A required plugin failed to load",
# run `xcodebuild -runFirstLaunch` one time.
#
# actool also writes an AppIcon.icns, but that file holds the raw ARGB entry ic04, which macOS 26
# decodes with yellow pixels. Thus only Assets.car goes into the app, next to our AppIcon.icns.
set -euo pipefail

dir=$(cd "$(dirname "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT

xcrun actool "$dir/AppIcon.icon" --compile "$out" --platform macosx --minimum-deployment-target 13.0 \
  --app-icon AppIcon --output-partial-info-plist "$out/partial.plist" --output-format human-readable-text
test "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIconName' "$out/partial.plist")" = AppIcon
cp "$out/Assets.car" "$dir/Inflexa Pro.app/Contents/Resources/Assets.car"

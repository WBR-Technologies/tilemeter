#!/bin/bash
# Builds Tilemeter.app and its DMG for one kind of Mac.
# Usage: mac-app/build.sh <arm64|x86_64> [version]
set -euo pipefail
cd "$(dirname "$0")/.."

ARCH="${1:-$(uname -m)}"
VERSION="${2:-1.0.0}"
case "$ARCH" in
  arm64)  NODE_ARCH=arm64; NAME=AppleSilicon ;;
  x86_64) NODE_ARCH=x64;   NAME=Intel ;;
  *) echo "Unknown chip type: $ARCH" >&2; exit 1 ;;
esac

WORK="build/$ARCH"
APP="$WORK/dmg/Tilemeter.app"
rm -rf "$WORK"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Helpers" "$APP/Contents/Resources/web" dist

# Node.js runs the usage server inside the app. Take the official build and verify it.
BASE="https://nodejs.org/dist/latest-v24.x"
curl -fsSL "$BASE/SHASUMS256.txt" -o "$WORK/SHASUMS256.txt"
ARCHIVE="$(awk -v end="darwin-$NODE_ARCH.tar.gz" 'index($2, end) && substr($2, length($2) - length(end) + 1) == end { print $2 }' "$WORK/SHASUMS256.txt")"
curl -fsSL "$BASE/$ARCHIVE" -o "$WORK/$ARCHIVE"
(cd "$WORK" && grep " $ARCHIVE\$" SHASUMS256.txt | shasum -a 256 -c -)
mkdir "$WORK/node"
tar -xzf "$WORK/$ARCHIVE" -C "$WORK/node" --strip-components 1
cp "$WORK/node/bin/node" "$APP/Contents/Helpers/node"
cp "$WORK/node/LICENSE" "$APP/Contents/Resources/Node-LICENSE.txt"

cp mac-app/Info.plist "$APP/Contents/"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $VERSION" "$APP/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $VERSION" "$APP/Contents/Info.plist"
cp mac-app/AppIcon.icns LICENSE THIRD-PARTY-NOTICES.md "$APP/Contents/Resources/"
cp -R index.html server.mjs icons fonts "$APP/Contents/Resources/web/"

xcrun swiftc -O -swift-version 5 -target "$ARCH-apple-macos13.5" \
  mac-app/main.swift -o "$APP/Contents/MacOS/Tilemeter"

# No paid Apple Developer ID, so the app is signed locally ("ad hoc").
codesign --force --sign - "$APP"
codesign --verify --deep --strict "$APP"

ln -s /Applications "$WORK/dmg/Applications"
for attempt in 1 2 3; do
  hdiutil create -volname Tilemeter -srcfolder "$WORK/dmg" -ov -format UDZO "dist/Tilemeter-$NAME.dmg" && break
  [ "$attempt" = 3 ] && exit 1
  sleep 5
done
echo "Built dist/Tilemeter-$NAME.dmg"

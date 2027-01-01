#!/bin/bash
# Build the local app and a drag-to-install disk image for a single architecture.
set -euo pipefail
cd "$(dirname "$0")/.."
ARCH="${1:-$(uname -m)}"
VERSION="${2:-1.0.0}"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Expected a version like 1.0.0" >&2; exit 1; }
SPARKLE_VERSION=2.11.2
SPARKLE_SHA=5bf1bedbee125ed4de7fa2499969976ba5bd8e2a5bd0c2e3a6ad8757178ac528
NODE_VERSION=24.24.0
case "$ARCH" in
  arm64)
    NODE_ARCH=arm64
    NAME=AppleSilicon
    SHA=a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14 ;;
  x86_64)
    NODE_ARCH=x64
    NAME=Intel
    SHA=584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272 ;;
  *) echo "Unknown chip type: $ARCH" >&2; exit 1 ;;
esac

WORK="build/$ARCH"
APP="$WORK/dmg/Tilemeter.app"
RES="$APP/Contents/Resources"
ARCHIVE="node-v$NODE_VERSION-darwin-$NODE_ARCH.tar.gz"
CACHE="build/cache/$ARCHIVE"
mkdir -p build/cache dist
if ! echo "$SHA  $CACHE" | shasum -a 256 -c - >/dev/null 2>&1; then
  curl --retry 3 -fsSL "https://nodejs.org/dist/v$NODE_VERSION/$ARCHIVE" -o "$CACHE.part"
  echo "$SHA  $CACHE.part" | shasum -a 256 -c -
  mv "$CACHE.part" "$CACHE"
fi

SPARKLE_ARCHIVE="Sparkle-$SPARKLE_VERSION.tar.xz"
SPARKLE="build/$ARCH/sparkle"
if ! echo "$SPARKLE_SHA  build/cache/$SPARKLE_ARCHIVE" | shasum -a 256 -c - >/dev/null 2>&1; then
  curl --retry 3 -fsSL "https://github.com/sparkle-project/Sparkle/releases/download/$SPARKLE_VERSION/$SPARKLE_ARCHIVE" -o "build/cache/$SPARKLE_ARCHIVE.part"
  echo "$SPARKLE_SHA  build/cache/$SPARKLE_ARCHIVE.part" | shasum -a 256 -c -
  mv "build/cache/$SPARKLE_ARCHIVE.part" "build/cache/$SPARKLE_ARCHIVE"
fi
rm -rf "$WORK/dmg" "$SPARKLE"
mkdir -p "$SPARKLE" "$APP/Contents/Frameworks"
tar -xf "build/cache/$SPARKLE_ARCHIVE" -C "$SPARKLE" Sparkle.framework LICENSE bin
codesign --verify --deep --strict "$SPARKLE/Sparkle.framework"
ditto "$SPARKLE/Sparkle.framework" "$APP/Contents/Frameworks/Sparkle.framework"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Helpers" "$RES/web"
tar -xOzf "$CACHE" "${ARCHIVE%.tar.gz}/bin/node" > "$APP/Contents/Helpers/node"
chmod 755 "$APP/Contents/Helpers/node"
tar -xOzf "$CACHE" "${ARCHIVE%.tar.gz}/LICENSE" > "$RES/Node-LICENSE.txt"
cp mac-app/Info.plist "$APP/Contents/"
PLIST="$APP/Contents/Info.plist"
plutil -replace CFBundleShortVersionString -string "$VERSION" "$PLIST"
plutil -replace CFBundleVersion -string "$VERSION" "$PLIST"
plutil -insert SUFeedURL -string "https://github.com/WBR-Technologies/tilemeter/releases/latest/download/appcast-$NAME.xml" "$PLIST"
cp "$SPARKLE/LICENSE" "$RES/Sparkle-LICENSE.txt"
cp mac-app/AppIcon.icns LICENSE THIRD-PARTY-NOTICES.md "$RES/"
cp -R index.html server.mjs icons src ui "$RES/web/"
xcrun swiftc -O -swift-version 5 -target "$ARCH-apple-macos13.5" \
  -F "$APP/Contents/Frameworks" -framework Sparkle -Xlinker -rpath -Xlinker '@executable_path/../Frameworks' \
  mac-app/*.swift -o "$APP/Contents/MacOS/Tilemeter"

codesign --force --sign - "$APP"
codesign --verify --deep --strict "$APP"
ln -s /Applications "$WORK/dmg/Applications"
DMG="dist/Tilemeter-$NAME.dmg"
for attempt in 1 2 3; do
  hdiutil create -volname Tilemeter -size 190m -srcfolder "$WORK/dmg" -ov -format UDZO "$DMG" && break
  [ "$attempt" = 3 ] && exit 1
  sleep 5
done
echo "Built $DMG"

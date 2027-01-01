#!/bin/bash
# Run an isolated copy with fixture providers. Never open real accounts during tests.
set -euo pipefail
cd "$(dirname "$0")/.."
temp="$(mktemp -d)"
trap 'rm -rf "$temp"' EXIT
arch="$(uname -m)"
app="$temp/Tilemeter.app"
ditto "build/$arch/dmg/Tilemeter.app" "$app"
web="$app/Contents/Resources/web"
plutil -replace CFBundleIdentifier -string "com.wbrtechnologies.tilemeter.test" "$app/Contents/Info.plist"
plutil -remove SUFeedURL "$app/Contents/Info.plist"
mkdir "$web/tests"
cp tests/sample.mjs "$web/tests/"
sed -i '' "s|^import providers from .*|import { sampleProviders } from './tests/sample.mjs'; const providers = sampleProviders();|" "$web/server.mjs"
grep -q 'const providers = sampleProviders()' "$web/server.mjs"
# Compile the native test with the same source and the packaged WebKit resources.
sed '/^application.run()/d' mac-app/main.swift > "$temp/main.swift"
cat tests/Smoke.swift >> "$temp/main.swift"
xcrun swiftc -swift-version 5 -target "$arch-apple-macos13.5" \
  -F "$app/Contents/Frameworks" -framework Sparkle -Xlinker -rpath -Xlinker '@executable_path/../Frameworks' \
  "$temp/main.swift" mac-app/LocalServer.swift mac-app/Updates.swift -o "$app/Contents/MacOS/Tilemeter"
codesign --force -s - "$app"
TILEMETER_READINGS="$temp/readings.json" "$app/Contents/MacOS/Tilemeter"

#!/bin/bash
# Sign the same DMGs people download. Each feed points at an immutable version URL.
set -euo pipefail
cd "$(dirname "$0")/.."
version="${1:?Supply a release version}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 1
: "${SPARKLE_PRIVATE_KEY:?Missing Sparkle signing key}"
key="$SPARKLE_PRIVATE_KEY"
unset SPARKLE_PRIVATE_KEY
tools="build/$(uname -m)/sparkle/bin"
prefix="https://github.com/WBR-Technologies/tilemeter/releases/download/v$version/"
sign() { printf '%s\n' "$key" | "$tools/$1" --ed-key-file - "${@:2}"; }

for name in AppleSilicon Intel; do
  folder="$(mktemp -d)"
  file="Tilemeter-$name.dmg"
  feed="dist/appcast-$name.xml"
  cp "dist/$file" "$folder/"
  sign generate_appcast --download-url-prefix "$prefix" -o "$feed" "$folder"
  sign sign_update --verify "$feed"
  url="$(xmllint --xpath 'string(/rss/channel/item/enclosure/@url)' "$feed")"
  signature="$(xmllint --xpath 'string(/rss/channel/item/enclosure/@*[local-name()="edSignature"])' "$feed")"
  [[ "$url" == "$prefix$file" && -n "$signature" ]]
  grep -Fq "<sparkle:version>$version</sparkle:version>" "$feed"
  sign sign_update --verify "dist/$file" "$signature"
  unlink "$folder/$file"
  rmdir "$folder"
done
(cd dist && shasum -a 256 Tilemeter-{AppleSilicon,Intel}.dmg appcast-{AppleSilicon,Intel}.xml > SHA256SUMS)

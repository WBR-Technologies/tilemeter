#!/bin/bash
# Build first so an interrupted build never replaces an installed app.
set -euo pipefail
cd "$(dirname "$0")"
ARCH="$(uname -m)"
mac-app/build.sh "$ARCH"
folder="/Applications"
if [ -d "$HOME/Applications/Tilemeter.app" ] || [ ! -w "$folder" ]; then
  folder="$HOME/Applications"
  mkdir -p "$folder"
fi
dest="$folder/Tilemeter.app"
stage="$(mktemp -d "$folder/.tilemeter.XXXXXXXX")"
trap 'rm -rf "$stage"' EXIT
ditto "build/$ARCH/dmg/Tilemeter.app" "$stage/Tilemeter.app"
codesign --verify --deep --strict "$stage/Tilemeter.app"
if [ -e "$dest" ]; then
  osascript -e 'if application id "com.wbrtechnologies.tilemeter" is running then tell application id "com.wbrtechnologies.tilemeter" to quit'
  backup="$HOME/.Trash/Tilemeter previous $(date +%Y%m%d-%H%M%S).app"
  mv "$dest" "$backup"
fi
if ! mv "$stage/Tilemeter.app" "$dest"; then
  if [ -n "${backup:-}" ]; then mv "$backup" "$dest"; fi
  exit 1
fi
open "$dest"

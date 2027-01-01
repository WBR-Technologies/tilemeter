#!/bin/bash
set -e
cd "$(dirname "$0")"
for dir in /Applications "$HOME/Applications" "build/$(uname -m)/dmg"; do
  node="$dir/Tilemeter.app/Contents/Helpers/node"
  if [ -x "$node" ]; then PORT=0 exec "$node" server.mjs --open; fi
done
if command -v node >/dev/null; then PORT=0 exec node server.mjs --open; fi
echo "Install Tilemeter or Node.js first."
exit 1

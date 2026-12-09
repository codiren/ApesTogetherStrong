#!/bin/bash
# Apes Together Strong - multiplayer server for macOS/Linux (same as "Start Server.bat").
# In the game's Multiplayer menu, add localhost:7777 (or this Mac's LAN address, e.g. 192.168.1.20:7777).
# Usage: ./start-server.sh [extra options]   e.g.  --sim off   --world other   --pvp on   --port 7777
# Defaults to world "mac-test": a copy of server/worlds/world made on first run, so the real world is never written.
cd "$(dirname "$0")" || exit 1
command -v node >/dev/null || { echo "Node.js is needed: brew install node"; exit 1; }

ARGS=("$@")
if [[ " $* " != *" --world "* ]]; then
  if [ ! -d server/worlds/mac-test ] && [ -d server/worlds/world ]; then
    cp -R server/worlds/world server/worlds/mac-test && echo "Copied server/worlds/world -> server/worlds/mac-test"
  fi
  ARGS+=(--world mac-test)
fi
# The world simulator runs the game in a hidden Chrome/Edge - point it at the macOS app.
if [[ " $* " != *" --browser "* ]]; then
  for b in "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
           "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" \
           "/Applications/Chromium.app/Contents/MacOS/Chromium"; do
    [ -x "$b" ] && { ARGS+=(--browser "$b"); break; }
  done
fi

exec node server/server.js --port 7777 --name "Apes Server" "${ARGS[@]}"

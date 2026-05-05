#!/bin/sh
# Dev entrypoint: runs node src/server.js and restarts on SIGHUP.
# Tilt live_update sends SIGHUP after syncing files, causing a fast restart
# without a full image rebuild.
RESTART=true
trap 'RESTART=true; kill $PID 2>/dev/null' HUP
trap 'RESTART=false; kill $PID 2>/dev/null; exit 0' TERM INT

while $RESTART; do
  RESTART=false
  node src/server.js &
  PID=$!
  wait $PID
  # Brief pause to avoid tight restart loops on crash
  sleep 0.5
done

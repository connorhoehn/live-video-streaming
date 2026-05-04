#!/bin/bash
# Validates that all server-side code uses Pino structured logging (hub#816)

set -e

echo "🔍 Validating structured logging migration..."

# Check for console.log/error/warn in server code
# Exception: src/handlers/api/index.js:327 is client-side JS served via res.send()
CONSOLE_USES=$(grep -rn "^\s*console\." src/ --include="*.js" | \
  grep -v "^\s*//" | \
  grep -v "src/handlers/api/index.js:327" || true)

if [ -n "$CONSOLE_USES" ]; then
  echo "❌ Found console statements in server code:"
  echo "$CONSOLE_USES"
  exit 1
fi

# Verify key subsystems use Pino
REQUIRED_FILES=(
  "src/mesh/MeshPipeManager.js"
  "src/recording/RecordingManager.js"
  "src/chat/ChatHub.js"
  "src/rtmp/RtmpIngestServer.js"
  "src/hls/HlsMuxer.js"
)

for file in "${REQUIRED_FILES[@]}"; do
  if ! grep -q "require.*log.*child.*subsystem" "$file"; then
    echo "❌ $file does not use Pino structured logging"
    exit 1
  fi
done

echo "✅ All server-side code uses Pino structured logging"
echo "✅ All key subsystems have subsystem-tagged loggers"
exit 0

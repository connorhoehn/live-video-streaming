#!/usr/bin/env bash
set -euo pipefail

# Syncs the distributed-core build artifacts into this repo's
# distributed-core/ directory for Docker builds. The Dockerfile
# COPY distributed-core/ /distributed-core/ needs pre-built dist/
# since the container has no TypeScript compiler.
#
# Usage: ./hack/sync-distributed-core.sh
#        Requires: ../distributed-core to exist with a current build.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"
DC_ROOT="${REPO_ROOT}/../distributed-core"
DC_LOCAL="${REPO_ROOT}/distributed-core"

if [ ! -d "$DC_ROOT" ]; then
  echo "ERROR: distributed-core not found at $DC_ROOT"
  echo "Clone it with: git clone git@github.com:connorhoehn/distributed-core.git ../distributed-core"
  exit 1
fi

if [ ! -d "$DC_ROOT/dist" ]; then
  echo "Building distributed-core..."
  (cd "$DC_ROOT" && npm run build)
fi

echo "Syncing dist/ and package.json..."
rm -rf "$DC_LOCAL/dist"
cp -r "$DC_ROOT/dist" "$DC_LOCAL/dist"
# Copy package.json but strip the "prepare" script so Docker npm install
# doesn't try to run tsc inside the container.
python3 -c "
import json, sys
with open('$DC_ROOT/package.json') as f:
    pkg = json.load(f)
scripts = pkg.get('scripts', {})
scripts.pop('prepare', None)
scripts.pop('prepublishOnly', None)
pkg['scripts'] = scripts
with open('$DC_LOCAL/package.json', 'w') as f:
    json.dump(pkg, f, indent=2)
    f.write('\n')
"

echo "Done. distributed-core $(python3 -c "import json; print(json.load(open('$DC_LOCAL/package.json'))['version'])")"

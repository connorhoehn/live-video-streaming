#!/usr/bin/env bash
# Launch the first node — acts as the seed (no CLUSTER_SEEDS).
#
# Run from the repo root:
#   ./examples/cluster-multinode/start-node-a.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

export NODE_ID="${NODE_ID:-$SCRIPT_DIR/.node-a-id}"
export CLUSTER_PORT="${CLUSTER_PORT:-9101}"
export CLUSTER_TRANSPORT="${CLUSTER_TRANSPORT:-tcp}"
export CLUSTER_SEEDS=""
export CLUSTER_ID="${CLUSTER_ID:-multinode-demo}"

cd "$REPO_ROOT"
exec npx ts-node examples/cluster-multinode/run.ts

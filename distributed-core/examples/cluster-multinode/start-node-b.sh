#!/usr/bin/env bash
# Launch the second node — joins via node A's seed address.
#
# Run from the repo root, after start-node-a.sh is already running:
#   ./examples/cluster-multinode/start-node-b.sh
#
# Killing this script (Ctrl+C) and restarting it preserves the node id via
# the NODE_ID file, so the cluster sees the same identity rejoin.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

export NODE_ID="${NODE_ID:-$SCRIPT_DIR/.node-b-id}"
export CLUSTER_PORT="${CLUSTER_PORT:-9102}"
export CLUSTER_TRANSPORT="${CLUSTER_TRANSPORT:-tcp}"
export CLUSTER_SEEDS="${CLUSTER_SEEDS:-127.0.0.1:9101}"
export CLUSTER_ID="${CLUSTER_ID:-multinode-demo}"

cd "$REPO_ROOT"
exec npx ts-node examples/cluster-multinode/run.ts

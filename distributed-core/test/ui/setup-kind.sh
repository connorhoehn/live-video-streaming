#!/usr/bin/env bash
# setup-kind.sh — boot a kind cluster, install CRDs, create sample CRs,
# and start kubectl proxy for the Playwright UI test suite.
#
# Usage:
#   ./test/ui/setup-kind.sh            # start cluster + proxy (blocks until Ctrl-C)
#   ./test/ui/setup-kind.sh --no-proxy # start cluster only (useful in CI pipelines
#                                      #   that manage the proxy themselves)
#   K8S_TEST_CLUSTER=my-cluster ./test/ui/setup-kind.sh   # use named cluster
#
# Environment variables:
#   K8S_TEST_CLUSTER — kind cluster name (default: dcore-ui-test)
#   K8S_PROXY_PORT   — kubectl proxy port (default: 8001)
#
# Deps: kind, kubectl, helm.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CLUSTER_NAME="${K8S_TEST_CLUSTER:-dcore-ui-test}"
PROXY_PORT="${K8S_PROXY_PORT:-8001}"
START_PROXY=true

for arg in "$@"; do
  case "$arg" in
    --no-proxy) START_PROXY=false ;;
  esac
done

# ---- Prerequisite check ----
for cmd in kind kubectl helm; do
  if ! command -v "$cmd" &>/dev/null; then
    echo "ERROR: '$cmd' is required but not found on PATH." >&2
    exit 1
  fi
done

# ---- Create cluster if it doesn't exist ----
if ! kind get clusters 2>/dev/null | grep -q "^${CLUSTER_NAME}$"; then
  echo "=== creating kind cluster: $CLUSTER_NAME ==="
  kind create cluster --name "$CLUSTER_NAME" --wait 60s
else
  echo "=== kind cluster '$CLUSTER_NAME' already exists, reusing ==="
fi

export KUBECONFIG
KUBECONFIG="$(kind get kubeconfig --name "$CLUSTER_NAME")"
echo "KUBECONFIG=$KUBECONFIG"

echo ""
echo "=== waiting for cluster nodes to be ready ==="
kubectl wait --for=condition=Ready nodes --all --timeout=90s

# ---- Install CRDs ----
echo ""
echo "=== installing distributed-core CRDs ==="
if helm list --kubeconfig "$KUBECONFIG" | grep -q "dcore-crds-test"; then
  helm upgrade dcore-crds-test "$REPO_ROOT/helm/distributed-core-crds" \
    --kubeconfig "$KUBECONFIG" --wait
else
  helm install dcore-crds-test "$REPO_ROOT/helm/distributed-core-crds" \
    --kubeconfig "$KUBECONFIG" --wait
fi

# ---- Apply sample CRs ----
echo ""
echo "=== applying sample CRs ==="
kubectl apply --kubeconfig "$KUBECONFIG" \
  -f "$REPO_ROOT/test/ui/fixtures/sample-crs.yaml" \
  --validate=false

echo ""
kubectl get clustermembers,workloads,applications,resourceclaims,resourceclasses,alertrules \
  --kubeconfig "$KUBECONFIG" -A 2>/dev/null || true

# ---- Export kubeconfig path for the proxy server ----
echo ""
echo "=== cluster is ready ==="
echo "KUBECONFIG=$KUBECONFIG"
echo "K8S_PROXY_PORT=$PROXY_PORT"

# ---- Start kubectl proxy (blocks until killed) ----
if [[ "$START_PROXY" == "true" ]]; then
  echo ""
  echo "=== starting kubectl proxy on port $PROXY_PORT ==="
  echo "(Press Ctrl-C to stop)"
  exec kubectl proxy \
    --kubeconfig "$KUBECONFIG" \
    --port="$PROXY_PORT" \
    --accept-hosts='.*' \
    --accept-paths='^/(api|apis|openapi|version)(/.*)?$'
fi

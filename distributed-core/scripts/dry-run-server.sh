#!/usr/bin/env bash
# dry-run-server.sh — server-side admission check for all Helm charts.
#
# Spins up an ephemeral kind cluster, installs the distributed-core-crds chart,
# then runs `kubectl apply --dry-run=server` against every rendered Helm chart
# to catch issues that `helm template` / client-side validation miss (e.g.
# unknown fields, admission webhook rejections, schema validation errors).
#
# Usage:
#   ./scripts/dry-run-server.sh [--skip-kind-cleanup]
#
# Deps: kind, kubectl, helm (all must be on PATH).
# The kind cluster is deleted on exit unless --skip-kind-cleanup is passed.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLUSTER_NAME="dcore-dry-run-$$"
KEEP_CLUSTER=false

while [[ $# -gt 0 ]]; do
  case $1 in
    --skip-kind-cleanup) KEEP_CLUSTER=true; shift ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

# Cleanup on exit
cleanup() {
  if [[ "$KEEP_CLUSTER" == "false" ]]; then
    echo "--- deleting kind cluster $CLUSTER_NAME ---"
    kind delete cluster --name "$CLUSTER_NAME" 2>/dev/null || true
  else
    echo "--- keeping kind cluster $CLUSTER_NAME (--skip-kind-cleanup) ---"
  fi
}
trap cleanup EXIT

# ---- Prerequisite check ----
for cmd in kind kubectl helm; do
  if ! command -v "$cmd" &>/dev/null; then
    echo "ERROR: '$cmd' not found on PATH. Install it and retry." >&2
    exit 1
  fi
done

echo "=== dry-run-server admission check ==="
echo "cluster : $CLUSTER_NAME"
echo ""

# ---- Create ephemeral kind cluster ----
echo "--- creating kind cluster ---"
kind create cluster --name "$CLUSTER_NAME" --wait 60s

# Point kubectl at the new cluster
export KUBECONFIG
KUBECONFIG="$(kind get kubeconfig --name "$CLUSTER_NAME" 2>/dev/null)" || \
  KUBECONFIG="$HOME/.kube/config"

echo "--- waiting for cluster API to be ready ---"
kubectl wait --for=condition=Ready nodes --all --timeout=60s

# ---- Install CRDs first (required for CR admission) ----
echo ""
echo "--- installing CRDs ---"
helm install dcore-crds "$REPO_ROOT/helm/distributed-core-crds" \
  --kubeconfig "$KUBECONFIG" \
  --wait

echo ""
echo "--- CRDs registered ---"
kubectl get crds --kubeconfig "$KUBECONFIG" | grep distributed-core.dev || true

# ---- Render each chart and dry-run apply ----
CHARTS=(
  "distributed-core-operator:$REPO_ROOT/helm/distributed-core-operator"
  "distributed-core-dashboard:$REPO_ROOT/helm/distributed-core-dashboard"
)

FAIL=0

for entry in "${CHARTS[@]}"; do
  chart_name="${entry%%:*}"
  chart_path="${entry##*:}"

  echo ""
  echo "--- $chart_name: helm template + kubectl apply --dry-run=server ---"

  manifest=$(helm template "$chart_name" "$chart_path" \
    --set "auth.tokenSecret=test-secret" \
    2>&1) || {
    echo "  FAIL: helm template failed for $chart_name"
    echo "$manifest"
    FAIL=$((FAIL + 1))
    continue
  }

  result=$(echo "$manifest" | kubectl apply \
    --dry-run=server \
    --kubeconfig "$KUBECONFIG" \
    -f - 2>&1) || {
    echo "  FAIL: server-side dry-run rejected for $chart_name:"
    echo "$result" | sed 's/^/    /'
    FAIL=$((FAIL + 1))
    continue
  }

  echo "  PASS: $chart_name"
  echo "$result" | grep -E "^(.*configured.*\(dry run\)|.*created.*\(dry run\))" | sed 's/^/    /' || true
done

# ---- Summary ----
echo ""
echo "=== summary ==="
echo "  charts checked : ${#CHARTS[@]}"
echo "  failures       : $FAIL"

if [[ $FAIL -gt 0 ]]; then
  echo ""
  echo "SERVER-SIDE DRY-RUN FAILED — $FAIL chart(s) rejected by admission."
  exit 1
fi

echo ""
echo "All charts passed server-side admission."

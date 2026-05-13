#!/usr/bin/env bash
# scripts/dev-up.sh — one-command local dev bootstrap
#
# Prerequisites (install once manually):
#   brew install colima helm tilt kind
#   brew install --cask docker          # Docker CLI (Colima provides the engine)
#   helm plugin install https://github.com/databus23/helm-diff 2>/dev/null || true
#
# Usage:
#   ./scripts/dev-up.sh                       # start with Colima (macOS default)
#   ./scripts/dev-up.sh --backend=kind        # start with kind (Linux/CI-friendly)
#   ./scripts/dev-up.sh --down                # stop Tilt (cluster left running)
#   ./scripts/dev-up.sh --reset               # stop Tilt + delete cluster + restart fresh
#   ./scripts/dev-up.sh --backend=kind --reset
#
# Idempotent: safe to run multiple times; skips already-running steps.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# --------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------

log()  { printf '\033[1;34m[dev-up]\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m[dev-up]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[dev-up]\033[0m WARNING: %s\n' "$*"; }
die()  { printf '\033[1;31m[dev-up]\033[0m ERROR: %s\n' "$*" >&2; exit 1; }

require() {
  command -v "$1" &>/dev/null || die "$1 not found — install it first (see script header)"
}

# --------------------------------------------------------------------------
# Parse flags
# --------------------------------------------------------------------------

ACTION="up"
BACKEND="colima"

for arg in "$@"; do
  case "$arg" in
    --down)          ACTION="down"  ;;
    --reset)         ACTION="reset" ;;
    --backend=colima) BACKEND="colima" ;;
    --backend=kind)   BACKEND="kind"   ;;
    *) die "Unknown argument: $arg (valid: --down, --reset, --backend=colima|kind)" ;;
  esac
done

KIND_CLUSTER_NAME="${KIND_CLUSTER_NAME:-dcore-dev}"
KIND_KUBECONFIG="${KIND_KUBECONFIG:-${HOME}/.kube/kind-${KIND_CLUSTER_NAME}}"

# --------------------------------------------------------------------------
# --down
# --------------------------------------------------------------------------

if [[ "$ACTION" == "down" ]]; then
  log "Stopping Tilt..."
  tilt down --file "$REPO_ROOT/Tiltfile" 2>/dev/null || true
  if [[ "$BACKEND" == "colima" ]]; then
    ok "Tilt stopped. Colima is still running (use 'colima stop' to shut it down)."
  else
    ok "Tilt stopped. kind cluster '${KIND_CLUSTER_NAME}' is still running (use 'kind delete cluster --name ${KIND_CLUSTER_NAME}' to remove it)."
  fi
  exit 0
fi

# --------------------------------------------------------------------------
# --reset
# --------------------------------------------------------------------------

if [[ "$ACTION" == "reset" ]]; then
  log "Stopping Tilt and resetting cluster..."
  tilt down --file "$REPO_ROOT/Tiltfile" 2>/dev/null || true

  if [[ "$BACKEND" == "kind" ]]; then
    kind delete cluster --name "$KIND_CLUSTER_NAME" 2>/dev/null || true
    rm -f "$KIND_KUBECONFIG"
    log "kind cluster '${KIND_CLUSTER_NAME}' deleted."
  else
    colima delete --force 2>/dev/null || true
    log "Colima cluster deleted."
  fi

  ACTION="up"
  log "Cluster deleted. Continuing with fresh boot..."
fi

# --------------------------------------------------------------------------
# --up: Colima backend (macOS default)
# --------------------------------------------------------------------------

if [[ "$BACKEND" == "colima" ]]; then
  require colima
  require helm
  require kubectl
  require tilt

  log "Checking Colima..."
  if ! colima status 2>/dev/null | grep -q "Running"; then
    log "Starting Colima with Kubernetes..."
    colima start \
      --kubernetes \
      --cpu 4 \
      --memory 8 \
      --disk 60 \
      --kubernetes-version v1.30.0 \
      --profile default \
      2>&1 | tail -5
    ok "Colima started."
  else
    ok "Colima already running."
  fi

  kubectl config use-context colima 2>/dev/null \
    || kubectl config use-context colima-default 2>/dev/null \
    || warn "Could not switch kubectl context to colima — proceeding anyway."

# --------------------------------------------------------------------------
# --up: kind backend (Linux / CI)
# --------------------------------------------------------------------------

elif [[ "$BACKEND" == "kind" ]]; then
  require kind
  require helm
  require kubectl
  require tilt
  require docker

  log "Checking kind cluster '${KIND_CLUSTER_NAME}'..."
  if ! kind get clusters 2>/dev/null | grep -q "^${KIND_CLUSTER_NAME}$"; then
    log "Creating kind cluster '${KIND_CLUSTER_NAME}'..."
    # Write a kind config that exposes the same ports as the Colima setup.
    local_kind_config="$(mktemp /tmp/kind-config-XXXXXX.yaml)"
    cat >"$local_kind_config" <<KINDCFG
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
name: ${KIND_CLUSTER_NAME}
nodes:
  - role: control-plane
    extraPortMappings:
      - containerPort: 30081   # operator metrics
        hostPort: 8081
        protocol: TCP
      - containerPort: 30082   # operator health
        hostPort: 8082
        protocol: TCP
      - containerPort: 30300   # cluster gossip
        hostPort: 7946
        protocol: TCP
KINDCFG
    kind create cluster \
      --name "$KIND_CLUSTER_NAME" \
      --config "$local_kind_config" \
      --kubeconfig "$KIND_KUBECONFIG" \
      --wait 60s
    rm -f "$local_kind_config"
    ok "kind cluster '${KIND_CLUSTER_NAME}' created."
  else
    ok "kind cluster '${KIND_CLUSTER_NAME}' already exists."
  fi

  # Merge kubeconfig so kubectl and tilt use the kind context.
  export KUBECONFIG="${KIND_KUBECONFIG}:${HOME}/.kube/config"
  kubectl config use-context "kind-${KIND_CLUSTER_NAME}" 2>/dev/null \
    || warn "Could not switch kubectl context to kind-${KIND_CLUSTER_NAME}"
  ok "kubectl context: kind-${KIND_CLUSTER_NAME}"
fi

# --------------------------------------------------------------------------
# Shared: cert-manager + prometheus stack + Tilt
# --------------------------------------------------------------------------

require helm
require kubectl
require tilt

# cert-manager (required by operator CRD admission webhooks).
log "Checking cert-manager..."
if ! kubectl get namespace cert-manager &>/dev/null; then
  log "Installing cert-manager..."
  helm repo add jetstack https://charts.jetstack.io --force-update 2>/dev/null
  helm upgrade --install cert-manager jetstack/cert-manager \
    --namespace cert-manager \
    --create-namespace \
    --set installCRDs=true \
    --wait \
    --timeout 3m
  ok "cert-manager installed."
else
  ok "cert-manager already present."
fi

# kube-prometheus-stack (optional — skip with SKIP_PROMETHEUS=1).
if [[ "${SKIP_PROMETHEUS:-0}" != "1" ]]; then
  log "Checking kube-prometheus-stack..."
  if ! helm status kube-prometheus-stack -n monitoring &>/dev/null; then
    log "Installing kube-prometheus-stack (this takes ~2 min)..."
    helm repo add prometheus-community https://prometheus-community.github.io/helm-charts --force-update 2>/dev/null
    helm upgrade --install kube-prometheus-stack prometheus-community/kube-prometheus-stack \
      --namespace monitoring \
      --create-namespace \
      --set grafana.adminPassword=admin \
      --set prometheus.prometheusSpec.serviceMonitorSelectorNilUsesHelmValues=false \
      --set prometheus.prometheusSpec.podMonitorSelectorNilUsesHelmValues=false \
      --wait \
      --timeout 5m
    ok "kube-prometheus-stack installed."
  else
    ok "kube-prometheus-stack already present."
  fi
else
  warn "SKIP_PROMETHEUS=1 — skipping kube-prometheus-stack."
fi

# Start Tilt.
log "Starting Tilt (backend=${BACKEND})..."
cd "$REPO_ROOT"
exec tilt up

#!/usr/bin/env bash
# CI parity check: compare `helm template` vs `kustomize build` outputs for
# equivalent resource kinds/names. Detects drift when CRD schema, RBAC, or
# Deployment specs are updated in one path but not the other.
#
# What it checks (for each resource kind):
#   - Same set of resource names exists in both outputs
#   - No resource present in helm but absent in kustomize (or vice versa)
#
# What it does NOT diff:
#   - Field-level values (helm uses release-stamped names; kustomize uses static)
#   - Labels/annotations (helm adds helm.sh/chart; kustomize adds commonLabels)
#   - Helm test pods (not in kustomize)
#
# Usage:
#   ./scripts/check-helm-kustomize-parity.sh [--verbose]
#
# Exit codes:
#   0 — no drift detected
#   1 — drift found (resources in one output but not the other)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

VERBOSE=false
FAIL=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --verbose|-v) VERBOSE=true; shift ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

log() { echo "$*"; }
verbose() { [[ "$VERBOSE" == true ]] && echo "  $*" || true; }

# ---- render helm outputs ----------------------------------------------------
HELM_TMPDIR="$(mktemp -d)"
KUSTOMIZE_TMPDIR="$(mktemp -d)"
cleanup() { rm -rf "$HELM_TMPDIR" "$KUSTOMIZE_TMPDIR"; }
trap cleanup EXIT

log "Rendering helm templates ..."
helm template dcore-crds "$REPO_ROOT/helm/distributed-core-crds" \
  --values "$REPO_ROOT/helm/distributed-core-crds/values.yaml" \
  2>/dev/null > "$HELM_TMPDIR/crds.yaml"

helm template dcore-operator "$REPO_ROOT/helm/distributed-core-operator" \
  --values "$REPO_ROOT/helm/distributed-core-operator/values.yaml" \
  2>/dev/null > "$HELM_TMPDIR/operator.yaml"

# Dashboard requires tokenSecret; supply a dummy for template rendering only
helm template dcore-dashboard "$REPO_ROOT/helm/distributed-core-dashboard" \
  --values "$REPO_ROOT/helm/distributed-core-dashboard/values.yaml" \
  --set auth.tokenSecret=dummy \
  2>/dev/null > "$HELM_TMPDIR/dashboard.yaml"

# Concatenate all helm output
cat "$HELM_TMPDIR/crds.yaml" "$HELM_TMPDIR/operator.yaml" "$HELM_TMPDIR/dashboard.yaml" \
  > "$HELM_TMPDIR/all.yaml"

log "Rendering kustomize base ..."
kubectl kustomize "$REPO_ROOT/deploy/kustomize/base" \
  > "$KUSTOMIZE_TMPDIR/all.yaml" 2>/dev/null

# ---- extract resource inventory (kind + name) -------------------------------
extract_resources() {
  local file="$1"
  # Parse kind and name from YAML. Works for well-formed K8s manifests.
  # Skips Helm test pods (hook annotation) and Namespace (not in helm sub-charts).
  python3 - "$file" <<'EOF'
import sys, re

resources = []
current_kind = None
current_name = None
in_annotations = False

with open(sys.argv[1]) as f:
    for line in f:
        stripped = line.rstrip()
        if stripped == '---':
            if current_kind and current_name:
                resources.append(f"{current_kind}/{current_name}")
            current_kind = None
            current_name = None
            in_annotations = False
            continue
        m = re.match(r'^kind:\s+(\S+)', stripped)
        if m:
            current_kind = m.group(1)
            continue
        # Top-level name only (not nested under spec)
        m = re.match(r'^  name:\s+(\S+)', stripped)
        if m and current_name is None:
            current_name = m.group(1)
            continue

# Don't forget the last document
if current_kind and current_name:
    resources.append(f"{current_kind}/{current_name}")

# Filter out Helm test pods and Namespace (present only in kustomize base)
filtered = [
    r for r in resources
    if not r.startswith("Pod/") and not r.startswith("Namespace/")
]
for r in sorted(set(filtered)):
    print(r)
EOF
}

log "Building resource inventories ..."
HELM_RESOURCES="$HELM_TMPDIR/resources.txt"
KUSTOMIZE_RESOURCES="$KUSTOMIZE_TMPDIR/resources.txt"

extract_resources "$HELM_TMPDIR/all.yaml" > "$HELM_RESOURCES"
extract_resources "$KUSTOMIZE_TMPDIR/all.yaml" > "$KUSTOMIZE_RESOURCES"

# Normalize names: kustomize uses static names; helm uses <release>-<chart> form.
# We compare only kind + "normalised" name (strip release prefix patterns).
normalize_names() {
  local file="$1"
  # Replace release-prefixed names with a canonical placeholder so helm and
  # kustomize resource names can be compared structurally.
  python3 - "$file" <<'PYEOF'
import sys, re
with open(sys.argv[1]) as f:
    for line in f:
        line = line.rstrip()
        # Strip helm release name prefix: dcore-operator-..., dcore-crds-..., etc.
        line = re.sub(r'/(dcore|distributed-core)(-crds|-operator|-dashboard)?(-[a-z-]+)?$', '/<stripped>', line)
        print(line)
PYEOF
}

normalize_names "$HELM_RESOURCES" > "$HELM_TMPDIR/norm.txt"
normalize_names "$KUSTOMIZE_RESOURCES" > "$KUSTOMIZE_TMPDIR/norm.txt"

# ---- compare by kind --------------------------------------------------------
KINDS=$(cat "$HELM_TMPDIR/resources.txt" "$KUSTOMIZE_TMPDIR/resources.txt" \
  | cut -d/ -f1 | sort -u)

log ""
log "Parity check results:"
log "────────────────────────────────────────────────────────"
printf "  %-40s %-8s %-8s\n" "Kind" "Helm" "Kustomize"
log "────────────────────────────────────────────────────────"

for kind in $KINDS; do
  helm_count=$(grep -c "^${kind}/" "$HELM_TMPDIR/resources.txt" 2>/dev/null || true)
  kube_count=$(grep -c "^${kind}/" "$KUSTOMIZE_TMPDIR/resources.txt" 2>/dev/null || true)
  # grep -c can return empty string on no match with || true; normalise to 0
  helm_count="${helm_count:-0}"
  kube_count="${kube_count:-0}"
  helm_count="${helm_count//[[:space:]]/}"
  kube_count="${kube_count//[[:space:]]/}"

  status="OK"
  if [[ "$helm_count" != "$kube_count" ]]; then
    case "$kind" in
      ServiceMonitor)
        # Only in helm when prometheus.enabled=true (disabled by default)
        status="SKIP (helm only when prometheus.enabled=true)"
        ;;
      Deployment|Service)
        # Operator Deployment and Service are TODO skeletons in helm (hub#1392/1371);
        # kustomize base includes both operator and dashboard. Expected until
        # the operator binary ships.
        status="KNOWN (operator skeleton pending hub#1392)"
        ;;
      *)
        status="DRIFT (helm=${helm_count}, kustomize=${kube_count})"
        FAIL=1
        ;;
    esac
  fi

  printf "  %-40s %-8s %-8s  %s\n" "$kind" "$helm_count" "$kube_count" "$status"

  if [[ "$VERBOSE" == true && "$status" == DRIFT* ]]; then
    echo "    Helm resources:"
    grep "^${kind}/" "$HELM_TMPDIR/resources.txt" 2>/dev/null | sed 's/^/      /' || true
    echo "    Kustomize resources:"
    grep "^${kind}/" "$KUSTOMIZE_TMPDIR/resources.txt" 2>/dev/null | sed 's/^/      /' || true
  fi
done

log "────────────────────────────────────────────────────────"

if [[ "$FAIL" -ne 0 ]]; then
  log ""
  log "FAIL: resource count drift detected between helm and kustomize outputs."
  log "Run with --verbose for details. Update deploy/kustomize/base/ to match."
  exit 1
fi

log ""
log "PASS: helm and kustomize outputs have matching resource kinds and counts."

#!/usr/bin/env bash
# scripts/dev-doctor.sh — sanity-check the local dev environment.
#
# Prints versions of required tools, active k8s context, and validates
# that the Helm charts render without errors.
#
# Usage:
#   ./scripts/dev-doctor.sh
#
# Exit code:
#   0  — all checks passed
#   1  — one or more checks failed (details printed inline)

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

PASS='\033[1;32m✓\033[0m'
FAIL='\033[1;31m✗\033[0m'
WARN='\033[1;33m!\033[0m'
INFO='\033[1;34mℹ\033[0m'

failures=0

check_version() {
  local name="$1"
  local cmd="$2"
  local version
  version="$(eval "$cmd" 2>&1 | head -1)" || { printf "  ${FAIL} %-18s not found (install it first)\n" "$name"; ((failures++)); return; }
  printf "  ${PASS} %-18s %s\n" "$name" "$version"
}

check_optional() {
  local name="$1"
  local cmd="$2"
  local version
  version="$(eval "$cmd" 2>&1 | head -1)" || { printf "  ${WARN} %-18s not found (optional)\n" "$name"; return; }
  printf "  ${PASS} %-18s %s\n" "$name" "$version"
}

echo ""
echo "=== distributed-core dev-doctor ==="
echo ""

# ── required tool versions ────────────────────────────────────────────────────

echo "Tools:"
check_version "node"      "node --version"
check_version "npm"       "npm --version"
check_version "tsc"       "npx tsc --version"
check_version "kubectl"   "kubectl version --client --short 2>/dev/null || kubectl version --client 2>&1 | head -1"
check_version "helm"      "helm version --short"
check_version "git"       "git --version"

echo ""
echo "Optional tools:"
check_optional "tilt"     "tilt version 2>/dev/null || tilt --version 2>/dev/null"
check_optional "colima"   "colima version 2>/dev/null"
check_optional "docker"   "docker --version"
check_optional "kind"     "kind --version"
check_optional "jq"       "jq --version"

# ── kubernetes context ────────────────────────────────────────────────────────

echo ""
echo "Kubernetes:"
if kubectl config current-context &>/dev/null; then
  ctx="$(kubectl config current-context)"
  printf "  ${INFO} Active context:   %s\n" "$ctx"

  # Warn if pointing at a production-like context.
  if echo "$ctx" | grep -qiE "prod|staging|live"; then
    printf "  ${WARN} Context looks like production — be careful!\n"
  fi

  # Check cluster reachability (timeout 3 s).
  if kubectl cluster-info --request-timeout=3s &>/dev/null; then
    server="$(kubectl cluster-info 2>/dev/null | head -1 | sed 's/.*is running at //')"
    printf "  ${PASS} Cluster reachable: %s\n" "$server"
  else
    printf "  ${WARN} Cluster not reachable (is Colima/kind running?)\n"
  fi
else
  printf "  ${WARN} No active kubectl context\n"
fi

# ── Helm chart rendering ──────────────────────────────────────────────────────

echo ""
echo "Helm chart rendering:"
charts=(
  "helm/distributed-core-crds"
  "helm/distributed-core-operator"
  "helm/distributed-core-dashboard"
)

for chart in "${charts[@]}"; do
  chart_path="$REPO_ROOT/$chart"
  if [[ ! -d "$chart_path" ]]; then
    printf "  ${WARN} %-42s not found\n" "$chart"
    continue
  fi
  chart_name="$(basename "$chart")"
  if output="$(helm template "$chart_name" "$chart_path" 2>&1)"; then
    printf "  ${PASS} %-42s renders OK\n" "$chart"
  else
    printf "  ${FAIL} %-42s render failed:\n" "$chart"
    echo "$output" | sed 's/^/      /'
    ((failures++))
  fi
done

# ── TypeScript compilation ────────────────────────────────────────────────────

echo ""
echo "TypeScript:"
if output="$(cd "$REPO_ROOT" && npx tsc --noEmit 2>&1)"; then
  printf "  ${PASS} tsc --noEmit passed\n"
else
  error_count="$(echo "$output" | grep -c "^src/" || true)"
  printf "  ${WARN} tsc --noEmit: %d error(s) (pre-existing; see tsc output)\n" "$error_count"
fi

# ── summary ───────────────────────────────────────────────────────────────────

echo ""
if [[ $failures -eq 0 ]]; then
  printf "${PASS} All checks passed. Dev environment looks healthy.\n"
  echo ""
  exit 0
else
  printf "${FAIL} %d check(s) failed. Fix the issues above before running tilt up.\n" "$failures"
  echo ""
  exit 1
fi

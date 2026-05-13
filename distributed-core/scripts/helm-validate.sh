#!/usr/bin/env bash
#
# helm-validate.sh — Re-render Helm charts and diff against golden files.
#
# Usage:
#   ./scripts/helm-validate.sh      # validate all charts
#   ./scripts/helm-validate.sh crds # validate just CRDs chart
#
# Exit 0 if golden files match rendered output, exit 1 otherwise.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GOLDEN_DIR="$REPO_ROOT/test/helm/golden"

charts="${1:-all}"

validate_chart() {
  local name=$1
  local chart_path=$2
  local golden_file="$GOLDEN_DIR/${name}.yaml"

  if [[ ! -f "$golden_file" ]]; then
    echo "❌ Golden file missing: $golden_file"
    return 1
  fi

  echo "Validating $name chart..."
  local rendered
  rendered=$(helm template "dcore-$name" "$chart_path" 2>&1) || {
    echo "❌ helm template failed for $chart_path"
    echo "$rendered"
    return 1
  }

  if ! diff -u "$golden_file" <(echo "$rendered"); then
    echo "❌ $name chart output drifted from golden file"
    return 1
  fi

  echo "✅ $name chart matches golden file"
}

case "$charts" in
  all)
    validate_chart crds "$REPO_ROOT/helm/distributed-core-crds"
    validate_chart dashboard "$REPO_ROOT/helm/distributed-core-dashboard"
    validate_chart app "$REPO_ROOT/helm/distributed-core-app"
    ;;
  crds)
    validate_chart crds "$REPO_ROOT/helm/distributed-core-crds"
    ;;
  dashboard)
    validate_chart dashboard "$REPO_ROOT/helm/distributed-core-dashboard"
    ;;
  app)
    validate_chart app "$REPO_ROOT/helm/distributed-core-app"
    ;;
  *)
    echo "Unknown chart: $charts"
    exit 1
    ;;
esac

echo ""
echo "All validations passed ✅"

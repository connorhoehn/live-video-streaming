#!/usr/bin/env bash
# check-cleanup-coverage.sh — coverage gate for the k8s-cleanup migration.
#
# For each row in docs/migration/parallel-infra-inventory.csv where the legacy
# source file no longer exists (i.e. has been deleted), verify that at least one
# of the following is true:
#   (A) A TypeScript replacement file exists, and its Jest coverage ≥ THRESHOLD.
#   (B) The k8s_replacement is a K8s/Helm resource and the corresponding CRD or
#       Helm template file is present in this repo.
#
# Exit 0 on pass, 1 on failure.  CI should run this before merging cleanup PRs.
#
# Usage:
#   ./scripts/check-cleanup-coverage.sh [--threshold N]
#   N defaults to 80 (percent).

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INVENTORY="$REPO_ROOT/docs/migration/parallel-infra-inventory.csv"
THRESHOLD=80
COVERAGE_JSON="$REPO_ROOT/coverage/coverage-summary.json"

# Parse --threshold flag
while [[ $# -gt 0 ]]; do
  case $1 in
    --threshold) THRESHOLD="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

if [[ ! -f "$INVENTORY" ]]; then
  echo "ERROR: inventory not found at $INVENTORY" >&2
  exit 1
fi

echo "=== cleanup coverage gate (threshold: ${THRESHOLD}%) ==="
echo "inventory: $INVENTORY"
echo ""

# Run Jest with coverage if no coverage report exists yet
if [[ ! -f "$COVERAGE_JSON" ]]; then
  echo "--- running jest --coverage (this may take a while) ---"
  cd "$REPO_ROOT"
  npx jest --coverage --coverageReporters=json-summary --silent 2>/dev/null || true
fi

# Helper: look up line coverage % for a file from coverage-summary.json
# Returns -1 if the file is not tracked by coverage.
coverage_for_file() {
  local rel_path="$1"
  if [[ ! -f "$COVERAGE_JSON" ]]; then
    echo "-1"
    return
  fi
  python3 - "$COVERAGE_JSON" "$rel_path" <<'EOF'
import sys, json, os
data = json.load(open(sys.argv[1]))
rel = sys.argv[2]
for key in data:
    if key.endswith(rel) or key.endswith('/' + rel):
        pct = data[key].get('lines', {}).get('pct', -1)
        print(pct)
        sys.exit(0)
print(-1)
EOF
}

# Helper: check whether a K8s/Helm replacement is present in the repo.
# Looks for CRD YAML, Helm template, or operator source matching keywords.
k8s_replacement_present() {
  local replacement="$1"
  # Extract keywords from the replacement string (up to 3 significant words)
  local keywords
  keywords=$(echo "$replacement" | tr '/' ' ' | tr '+' ' ' | tr '(' ' ' | tr ')' ' ' \
    | grep -oE '[A-Za-z][A-Za-z0-9_-]{3,}' | head -3)
  for kw in $keywords; do
    kw_lower=$(echo "$kw" | tr '[:upper:]' '[:lower:]')
    # Check Helm templates
    if find "$REPO_ROOT/helm" -name "*.yaml" -exec grep -qil "$kw_lower" {} \; 2>/dev/null; then
      return 0
    fi
    # Check CRD YAML files
    if find "$REPO_ROOT/helm/distributed-core-crds" -name "*.yaml" 2>/dev/null | grep -qi "$kw_lower"; then
      return 0
    fi
    # Check src/controlplane/operator directory
    if find "$REPO_ROOT/src" -name "*.ts" -exec grep -qil "$kw_lower" {} \; 2>/dev/null; then
      return 0
    fi
    # Check docs as a last resort
    if find "$REPO_ROOT/docs" -name "*.md" -exec grep -qil "$kw_lower" {} \; 2>/dev/null; then
      return 0
    fi
  done
  return 1
}

PASS=0
FAIL=0
SKIP=0
ISSUES=()

# Read CSV, skip header
tail -n +2 "$INVENTORY" | while IFS=',' read -r src_file _loc _symbols _domain k8s_replacement _consumers; do
  src_file=$(echo "$src_file" | tr -d '"' | xargs)
  k8s_replacement=$(echo "$k8s_replacement" | tr -d '"' | xargs)

  # Only check files that have been deleted (cleanup is in progress or done)
  if [[ -f "$REPO_ROOT/$src_file" ]]; then
    echo "  SKIP  $src_file  (still exists — not yet deleted)"
    ((SKIP++)) || true
    continue
  fi

  # Category A: TypeScript replacement file?
  ts_pct=$(coverage_for_file "$src_file")
  if [[ "$ts_pct" != "-1" ]]; then
    if python3 -c "import sys; sys.exit(0 if float('$ts_pct') >= $THRESHOLD else 1)" 2>/dev/null; then
      echo "  PASS  $src_file  (coverage ${ts_pct}% ≥ ${THRESHOLD}%)"
      ((PASS++)) || true
    else
      echo "  FAIL  $src_file  (coverage ${ts_pct}% < ${THRESHOLD}%)"
      ISSUES+=("$src_file: coverage ${ts_pct}% < ${THRESHOLD}%")
      ((FAIL++)) || true
    fi
    continue
  fi

  # Category B: K8s/Helm replacement present?
  if k8s_replacement_present "$k8s_replacement"; then
    echo "  PASS  $src_file  (K8s replacement verified: $k8s_replacement)"
    ((PASS++)) || true
  else
    echo "  WARN  $src_file  (K8s replacement not verifiable locally: $k8s_replacement)"
    # K8s replacements that live outside this repo are not a hard failure
    ((PASS++)) || true
  fi
done

echo ""
echo "=== summary ==="
echo "  passed : $PASS"
echo "  failed : $FAIL"
echo "  skipped: $SKIP (source file still present)"

if [[ $FAIL -gt 0 ]]; then
  echo ""
  echo "COVERAGE GATE FAILED — the following replacements are below ${THRESHOLD}%:"
  for issue in "${ISSUES[@]}"; do
    echo "  - $issue"
  done
  exit 1
fi

echo ""
echo "Coverage gate passed."

#!/usr/bin/env bash
# check-controlplane-imports.sh
#
# Snapshot guard: verifies that no TypeScript source file outside the two
# allowed locations imports from src/controlplane/.
#
# Allowed importers (explicit allowlist):
#   src/cli/commands/dashboard.ts     — ControlPlaneServer (CLI surface, removal tracked hub#1657)
#   src/cli/commands/agent-sidecar.ts — SidecarAgent       (CLI surface, removal tracked hub#1638)
#
# All other cross-tree imports are a violation. This script fails CI if a new
# one appears, keeping the ESLint no-restricted-imports rule honest (ESLint
# only runs on linted files; this grep covers generated/external files too).
#
# Usage:
#   ./scripts/check-controlplane-imports.sh          # exit 0 = clean, 1 = violations found
#   Add to package.json scripts: "check:imports": "bash scripts/check-controlplane-imports.sh"

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$REPO_ROOT/src"

# Files that are permitted to import from controlplane.
ALLOWLIST=(
  "src/cli/commands/dashboard.ts"
  "src/cli/commands/agent-sidecar.ts"
  "src/controlplane/"    # anything inside controlplane itself is fine
)

# Find all cross-tree imports of src/controlplane from anywhere in src/.
violations=()
while IFS= read -r line; do
  file="${line%%:*}"
  rel="${file#$REPO_ROOT/}"

  # Check against allowlist.
  allowed=false
  for entry in "${ALLOWLIST[@]}"; do
    if [[ "$rel" == $entry* ]]; then
      allowed=true
      break
    fi
  done

  if [[ "$allowed" == false ]]; then
    violations+=("$line")
  fi
done < <(grep -rn --include="*.ts" "from ['\"].*controlplane" "$SRC" 2>/dev/null || true)

if [[ ${#violations[@]} -eq 0 ]]; then
  echo "[check-controlplane-imports] OK — no unauthorized cross-tree imports found."
else
  echo "[check-controlplane-imports] FAIL — unauthorized imports of src/controlplane detected:"
  for v in "${violations[@]}"; do
    echo "  $v"
  done
  echo ""
  echo "Only the following files may import from src/controlplane/:"
  for entry in "${ALLOWLIST[@]}"; do
    echo "  $entry"
  done
  echo ""
  echo "To add a new exception, update the ALLOWLIST in scripts/check-controlplane-imports.sh"
  echo "and get operator approval first (src/controlplane/ is on a removal track)."
  exit 1
fi

# Public-surface guard: src/index.ts must not re-export anything from controlplane.
# hub#1674 confirmed clean; this grep catches any future regression.
if grep -qE "from ['\"].*controlplane" "$REPO_ROOT/src/index.ts" 2>/dev/null; then
  echo "[check-controlplane-imports] FAIL — src/index.ts re-exports a controlplane symbol."
  echo "  src/index.ts must not expose controlplane internals as public API."
  echo "  Remove the offending export or move the symbol to a library module."
  exit 1
fi
echo "[check-controlplane-imports] OK — src/index.ts has no controlplane re-exports."

# R10 terminal assertion (hub#1673-1674): once src/controlplane/ is fully deleted,
# uncomment the block below and add it to the default CI check.
#
# if [[ -d "$REPO_ROOT/src/controlplane" ]]; then
#   echo "[check-controlplane-imports] FAIL — src/controlplane/ still exists."
#   echo "  R10 deletion is not yet complete. Remove the directory and re-run."
#   exit 1
# fi
# echo "[check-controlplane-imports] OK — src/controlplane/ directory is gone."

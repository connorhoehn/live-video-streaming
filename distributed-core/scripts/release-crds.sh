#!/usr/bin/env bash
# scripts/release-crds.sh — detect CRD changes since last tag and stub a handoff doc.
#
# Usage:
#   ./scripts/release-crds.sh                 # diff vs latest tag
#   ./scripts/release-crds.sh v0.13.0         # diff vs specific tag
#   ./scripts/release-crds.sh --dry-run       # print diff, don't write file
#
# Output:
#   docs/handoff/vNEXT-crd-changes.md  (if changes detected)
#
# Exit codes:
#   0  — no CRD changes
#   2  — CRD changes detected + handoff stub written (or printed with --dry-run)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
CRD_TEMPLATES_DIR="$REPO_ROOT/helm/distributed-core-crds/templates"
HANDOFF_DIR="$REPO_ROOT/docs/handoff"

# ── parse args ────────────────────────────────────────────────────────────────

DRY_RUN=0
BASE_TAG=""

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    v*|[0-9]*) BASE_TAG="$arg" ;;
    *) echo "Usage: $0 [--dry-run] [<tag>]" >&2; exit 1 ;;
  esac
done

# If no tag provided, use the latest tag on the current branch.
if [[ -z "$BASE_TAG" ]]; then
  BASE_TAG="$(git -C "$REPO_ROOT" describe --tags --abbrev=0 2>/dev/null || echo "")"
  if [[ -z "$BASE_TAG" ]]; then
    echo "[release-crds] No git tags found. Comparing against initial commit."
    BASE_TAG="$(git -C "$REPO_ROOT" rev-list --max-parents=0 HEAD)"
  fi
fi

echo "[release-crds] Comparing CRD templates vs ${BASE_TAG}..."

# ── collect changed CRD files ────────────────────────────────────────────────

changed_files=()
added_files=()
removed_files=()

while IFS= read -r line; do
  status="${line:0:1}"
  file="${line:2}"
  if [[ "$file" == helm/distributed-core-crds/templates/*.yaml ]]; then
    case "$status" in
      A) added_files+=("$file") ;;
      D) removed_files+=("$file") ;;
      M) changed_files+=("$file") ;;
    esac
  fi
done < <(git -C "$REPO_ROOT" diff --name-status "${BASE_TAG}"..HEAD -- "helm/distributed-core-crds/templates/")

total=$(( ${#added_files[@]} + ${#changed_files[@]} + ${#removed_files[@]} ))

if [[ $total -eq 0 ]]; then
  echo "[release-crds] No CRD changes since ${BASE_TAG}. Nothing to do."
  exit 0
fi

# ── build summary of each changed CRD ────────────────────────────────────────

crd_details=""

for f in "${added_files[@]}"; do
  crd_name="$(basename "$f" .yaml)"
  crd_details+="### ${crd_name} (NEW)\n\n"
  kind_line="$(git -C "$REPO_ROOT" show "HEAD:${f}" 2>/dev/null | grep "^  kind: " | head -1 || echo "  kind: unknown")"
  crd_details+="- Kind: \`$(echo "$kind_line" | sed 's/.*kind: //')\`\n"
  crd_details+="- Group: \`distributed-core.dev\`\n"
  crd_details+="\n**Consumers**: Update kubeconfig/RBAC to include this resource.\n\n"
done

for f in "${changed_files[@]}"; do
  crd_name="$(basename "$f" .yaml)"
  crd_details+="### ${crd_name} (MODIFIED)\n\n"
  diff_output="$(git -C "$REPO_ROOT" diff "${BASE_TAG}"..HEAD -- "$f" 2>/dev/null | grep "^[+-]" | grep -v "^[+-][+-][+-]" | head -30 || echo "(diff unavailable)")"
  crd_details+="\`\`\`diff\n${diff_output}\n\`\`\`\n\n"
done

for f in "${removed_files[@]}"; do
  crd_name="$(basename "$f" .yaml)"
  crd_details+="### ${crd_name} (REMOVED)\n\n"
  crd_details+="**Consumers**: Remove any code or RBAC referencing this resource.\n\n"
done

# ── generate handoff stub ────────────────────────────────────────────────────

version_hint="$(git -C "$REPO_ROOT" describe --tags --long 2>/dev/null | sed 's/-[0-9]*-g[0-9a-f]*//' || echo "vNEXT")"
release_date="$(date +%Y-%m-%d)"
output_file="${HANDOFF_DIR}/${version_hint}-crd-changes.md"

content="# CRD Changes Handoff: ${version_hint}

**Date**: ${release_date}
**Base**: ${BASE_TAG} → HEAD
**CRDs changed**: ${total} (${#added_files[@]} added, ${#changed_files[@]} modified, ${#removed_files[@]} removed)

---

## Summary

<!-- TODO: add a 2-3 sentence summary of what changed and why -->

## Per-CRD Changes

$(printf '%b' "$crd_details")
---

## Migration steps for consumers

1. Update CRDs in cluster:
   \`\`\`sh
   helm upgrade --install dcore-crds helm/distributed-core-crds \\
     -n dcore-system --create-namespace
   \`\`\`
2. For each modified CRD, check if any field was renamed or removed and update consumers.
3. For new CRDs, add RBAC rules to operator/dashboard ClusterRoles as needed.

## Downstream repos to notify

- websocket-gateway
- vnl-ads
- live-video-streaming

<!-- TODO: add PR links once filed -->
"

if [[ $DRY_RUN -eq 1 ]]; then
  echo ""
  echo "=== DRY RUN — would write to: ${output_file} ==="
  echo ""
  echo "$content"
else
  mkdir -p "$HANDOFF_DIR"
  echo "$content" > "$output_file"
  echo "[release-crds] Handoff doc written to: ${output_file}"
  echo "[release-crds] Edit the TODO sections and commit before releasing."
fi

exit 2

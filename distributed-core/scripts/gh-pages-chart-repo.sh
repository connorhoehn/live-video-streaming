#!/usr/bin/env bash
# Publish distributed-core Helm charts to the gh-pages branch as a classic
# HTTP chart repository (index.yaml + .tgz files). Consumers can then:
#
#   helm repo add dcore https://<owner>.github.io/distributed-core
#   helm install dcore-crds dcore/distributed-core-crds --version X.Y.Z
#
# This is the fallback distribution path alongside OCI (scripts/helm-release.sh).
# Use OCI when the registry is available; use gh-pages when consumers are in
# environments that don't support OCI Helm registries (helm < 3.8, air-gapped).
#
# Usage:
#   ./scripts/gh-pages-chart-repo.sh --version X.Y.Z [--dry-run]
#
# Prerequisites:
#   - helm v3.x
#   - git (with write access to origin)
#   - The gh-pages branch must exist: `git checkout --orphan gh-pages && git push -u origin gh-pages`
#
# What this script does:
#   1. Packages all four charts to a temp directory.
#   2. Checks out the gh-pages branch into a temp worktree.
#   3. Copies new .tgz files; re-generates index.yaml with `helm repo index --merge`.
#   4. Commits and pushes.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

VERSION=""
DRY_RUN=false
SKIP_LOGIN=false

usage() {
  cat >&2 <<EOF
Usage: $0 --version X.Y.Z [options]

Options:
  --version   X.Y.Z   Chart version to publish (required)
  --dry-run           Package charts and generate index but do not commit/push
  -h, --help          Show this message
EOF
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)   VERSION="$2"; shift 2 ;;
    --dry-run)   DRY_RUN=true; shift ;;
    -h|--help)   usage ;;
    *) echo "Unknown argument: $1" >&2; usage ;;
  esac
done

[[ -z "$VERSION" ]] && { echo "ERROR: --version is required" >&2; usage; }
SEMVER_RE='^[0-9]+\.[0-9]+\.[0-9]+$'
[[ "$VERSION" =~ $SEMVER_RE ]] || { echo "ERROR: --version must be X.Y.Z, got: $VERSION" >&2; exit 1; }

# ---- package charts ---------------------------------------------------------
PACKAGE_DIR="$(mktemp -d)"
WORKTREE_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$PACKAGE_DIR"
  # Only remove worktree if we created it
  if git -C "$REPO_ROOT" worktree list | grep -q "$WORKTREE_DIR" 2>/dev/null; then
    git -C "$REPO_ROOT" worktree remove --force "$WORKTREE_DIR" 2>/dev/null || true
  fi
  rm -rf "$WORKTREE_DIR"
}
trap cleanup EXIT

SUB_CHARTS=(
  "distributed-core-crds"
  "distributed-core-operator"
  "distributed-core-dashboard"
)

echo "distributed-core gh-pages chart repo publish v$VERSION"
echo ""

echo "Packaging sub-charts ..."
for chart in "${SUB_CHARTS[@]}"; do
  helm package "$REPO_ROOT/helm/$chart" \
    --version "$VERSION" \
    --destination "$PACKAGE_DIR"
  echo "  Packaged: $chart-$VERSION.tgz"
done

# Package umbrella: copy sub-chart tarballs into charts/ for dep resolution
UMBRELLA_DIR="$REPO_ROOT/helm/distributed-core"
mkdir -p "$UMBRELLA_DIR/charts"
for pkg in "$PACKAGE_DIR"/*.tgz; do
  cp "$pkg" "$UMBRELLA_DIR/charts/"
done

# Use helm dep build with bitnami repo pre-added; stub missing external deps
helm repo add bitnami https://charts.bitnami.com/bitnami 2>/dev/null || true
helm repo update 2>/dev/null | grep -E "Successfully|Failed" || true

if ! helm dep build "$UMBRELLA_DIR" 2>&1; then
  echo "INFO: Stubbing unfetchable optional deps (elasticmq, redis) ..." >&2
  local_stub_dir="$(mktemp -d)"
  for dep_name in elasticmq redis; do
    if ! ls "$UMBRELLA_DIR/charts/$dep_name-"*.tgz &>/dev/null; then
      mkdir -p "$local_stub_dir/$dep_name"
      printf 'apiVersion: v2\nname: %s\nversion: 0.0.0\n' "$dep_name" \
        > "$local_stub_dir/$dep_name/Chart.yaml"
      helm package "$local_stub_dir/$dep_name" --destination "$UMBRELLA_DIR/charts" >/dev/null
    fi
  done
  rm -rf "$local_stub_dir"
fi

helm package "$UMBRELLA_DIR" --version "$VERSION" --destination "$PACKAGE_DIR"
echo "  Packaged: distributed-core-$VERSION.tgz"

# Clean up charts/ from umbrella source tree
for chart in "${SUB_CHARTS[@]}"; do
  rm -f "$UMBRELLA_DIR/charts/$chart-"*.tgz
done
for dep_name in elasticmq redis; do
  rm -f "$UMBRELLA_DIR/charts/$dep_name-"*.tgz
done

echo ""
echo "Packages:"
ls -1 "$PACKAGE_DIR"/*.tgz | while read -r f; do echo "  $(basename "$f")"; done

# ---- set up gh-pages worktree -----------------------------------------------
echo ""
echo "Setting up gh-pages worktree ..."

# Check if gh-pages branch exists
if ! git -C "$REPO_ROOT" ls-remote --exit-code origin gh-pages &>/dev/null; then
  echo "ERROR: gh-pages branch does not exist on origin." >&2
  echo "Create it first:" >&2
  echo "  git checkout --orphan gh-pages" >&2
  echo "  git rm -rf ." >&2
  echo "  git commit --allow-empty -m 'Initial gh-pages'" >&2
  echo "  git push -u origin gh-pages" >&2
  echo "  git checkout -" >&2
  exit 1
fi

git -C "$REPO_ROOT" worktree add "$WORKTREE_DIR" gh-pages

# ---- copy tarballs + regenerate index ---------------------------------------
echo "Copying chart tarballs to gh-pages ..."
cp "$PACKAGE_DIR"/*.tgz "$WORKTREE_DIR/"

# Determine the GitHub Pages URL for this repo
REPO_URL=""
if git -C "$REPO_ROOT" remote get-url origin &>/dev/null; then
  ORIGIN=$(git -C "$REPO_ROOT" remote get-url origin)
  # ssh: git@github.com:owner/repo.git → https://owner.github.io/repo
  # https: https://github.com/owner/repo → https://owner.github.io/repo
  if [[ "$ORIGIN" =~ github\.com[:/]([^/]+)/([^/.]+) ]]; then
    OWNER="${BASH_REMATCH[1]}"
    REPONAME="${BASH_REMATCH[2]}"
    REPO_URL="https://${OWNER}.github.io/${REPONAME}"
  fi
fi

echo "Regenerating index.yaml ..."
if [[ -f "$WORKTREE_DIR/index.yaml" ]]; then
  # Merge: keep existing chart versions, add new ones
  helm repo index "$WORKTREE_DIR" \
    ${REPO_URL:+--url "$REPO_URL"} \
    --merge "$WORKTREE_DIR/index.yaml"
else
  helm repo index "$WORKTREE_DIR" \
    ${REPO_URL:+--url "$REPO_URL"}
fi

echo "  index.yaml regenerated ($(grep -c "^  version:" "$WORKTREE_DIR/index.yaml" 2>/dev/null || echo '?') chart versions)"

# ---- commit and push --------------------------------------------------------
if [[ "$DRY_RUN" == true ]]; then
  echo ""
  echo "[dry-run] Would commit and push to gh-pages:"
  git -C "$WORKTREE_DIR" diff --stat HEAD 2>/dev/null || git -C "$WORKTREE_DIR" status --short
  echo ""
  echo "Done (dry-run)."
  exit 0
fi

echo ""
echo "Committing to gh-pages ..."
git -C "$WORKTREE_DIR" add .
git -C "$WORKTREE_DIR" commit -m "chore: add distributed-core charts v$VERSION

$(date -u +%Y-%m-%dT%H:%M:%SZ)"

echo "Pushing gh-pages ..."
git -C "$WORKTREE_DIR" push origin gh-pages

echo ""
echo "Done. Chart repository published at:"
echo "  ${REPO_URL:-https://<owner>.github.io/<repo>}"
echo ""
echo "Add the repo:"
echo "  helm repo add dcore ${REPO_URL:-https://<owner>.github.io/<repo>}"
echo "  helm repo update"
echo "  helm search repo dcore"

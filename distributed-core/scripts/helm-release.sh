#!/usr/bin/env bash
# Package and push distributed-core Helm charts to GHCR as OCI artifacts.
#
# Usage:
#   ./scripts/helm-release.sh --version X.Y.Z [--registry ghcr.io/OWNER] [--dry-run]
#
# Prerequisites:
#   - helm v3.8+ (OCI support is GA)
#   - docker or GITHUB_TOKEN env var for registry login
#     (echo $GITHUB_TOKEN | helm registry login ghcr.io -u USERNAME --password-stdin)
#
# Publishes:
#   oci://REGISTRY/distributed-core-crds:X.Y.Z
#   oci://REGISTRY/distributed-core-operator:X.Y.Z
#   oci://REGISTRY/distributed-core-dashboard:X.Y.Z
#   oci://REGISTRY/distributed-core:X.Y.Z          (umbrella)
#
# The CRD chart is pushed first so consumers can install it independently.
# Sub-charts are packaged locally (file:// deps); the umbrella chart is
# packaged with resolved .tgz dependencies via `helm dep update`.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# ---- defaults ---------------------------------------------------------------
VERSION=""
REGISTRY="ghcr.io/distributed-core"
DRY_RUN=false
SKIP_LOGIN=false
SKIP_UMBRELLA=false
PACKAGE_DIR="$(mktemp -d)"
# -----------------------------------------------------------------------------

usage() {
  cat >&2 <<EOF
Usage: $0 --version X.Y.Z [options]

Options:
  --version        X.Y.Z   Chart version to package and push (required)
  --registry       URL      OCI registry prefix (default: ghcr.io/distributed-core)
  --dry-run                 Package charts but skip the push step
  --skip-login              Skip helm registry login (credentials already cached)
  --skip-umbrella           Skip umbrella chart packaging (use when external dep
                            repos are not reachable, e.g. in air-gapped envs)
  -h, --help                Show this message
EOF
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)        VERSION="$2";        shift 2 ;;
    --registry)       REGISTRY="$2";       shift 2 ;;
    --dry-run)        DRY_RUN=true;        shift ;;
    --skip-login)     SKIP_LOGIN=true;     shift ;;
    --skip-umbrella)  SKIP_UMBRELLA=true;  shift ;;
    -h|--help)        usage ;;
    *) echo "Unknown argument: $1" >&2; usage ;;
  esac
done

[[ -z "$VERSION" ]] && { echo "ERROR: --version is required" >&2; usage; }

SEMVER_RE='^[0-9]+\.[0-9]+\.[0-9]+$'
if ! [[ "$VERSION" =~ $SEMVER_RE ]]; then
  echo "ERROR: --version must be X.Y.Z, got: $VERSION" >&2
  exit 1
fi

# Strip trailing slash from registry
REGISTRY="${REGISTRY%/}"

# ---- registry login ---------------------------------------------------------
login_registry() {
  local registry_host
  registry_host="$(echo "$REGISTRY" | cut -d/ -f1)"

  if [[ -z "${GITHUB_TOKEN:-}" ]]; then
    echo "INFO: GITHUB_TOKEN not set — attempting cached credentials for $registry_host"
    return 0
  fi

  echo "Logging in to $registry_host ..."
  echo "$GITHUB_TOKEN" | helm registry login "$registry_host" \
    --username "${GITHUB_ACTOR:-$(git config user.email)}" \
    --password-stdin
}

# ---- chart ordering ---------------------------------------------------------
# Sub-charts must be packaged before the umbrella resolves its file:// deps.
SUB_CHARTS=(
  "distributed-core-crds"
  "distributed-core-operator"
  "distributed-core-dashboard"
)
UMBRELLA_CHART="distributed-core"

# ---- package sub-charts -----------------------------------------------------
package_chart() {
  local chart="$1"
  local chart_dir="$REPO_ROOT/helm/$chart"

  if [[ ! -d "$chart_dir" ]]; then
    echo "ERROR: chart directory not found: $chart_dir" >&2
    exit 1
  fi

  echo "Packaging $chart ..."
  helm package "$chart_dir" \
    --version "$VERSION" \
    --destination "$PACKAGE_DIR"
}

# ---- ensure helm repos are added --------------------------------------------
add_helm_repos() {
  echo "Adding Helm repositories ..."
  # Add repositories for optional external deps in the umbrella chart.
  # Failures are non-fatal — if the repo is unreachable the dep will be
  # skipped, and operators who never enable that feature are unaffected.
  helm repo add bitnami https://charts.bitnami.com/bitnami 2>/dev/null || true
  # elasticmq: replace URL with your chart repository if using this dep.
  # helm repo add elasticmq https://your-elasticmq-charts-repo 2>/dev/null || true
  helm repo update 2>/dev/null | grep -E "Successfully|Failed" || true
}

# ---- package umbrella (needs dep update first) ------------------------------
package_umbrella() {
  local chart_dir="$REPO_ROOT/helm/$UMBRELLA_CHART"

  add_helm_repos

  echo "Resolving umbrella chart dependencies ..."
  # Copy sub-chart tarballs into a local charts/ cache so helm dep update can
  # resolve the file:// repositories without running a chartmuseum.
  local charts_cache="$chart_dir/charts"
  mkdir -p "$charts_cache"
  for pkg in "$PACKAGE_DIR"/*.tgz; do
    cp "$pkg" "$charts_cache/"
  done

  # helm dep update fetches/updates all dependencies. Optional external deps
  # (elasticmq, redis) that are disabled by default are fetched if their repos
  # are reachable, allowing consumers to toggle them on later.
  if ! helm dep update "$chart_dir" 2>&1; then
    echo "WARN: helm dep update encountered errors for some repositories." >&2
    echo "WARN: Creating minimal stubs for unfetchable optional deps ..." >&2

    # Verify required sub-charts are present
    for chart in "${SUB_CHARTS[@]}"; do
      if ! ls "$charts_cache/$chart-"*.tgz &>/dev/null; then
        echo "ERROR: Required sub-chart missing from charts/: $chart" >&2
        exit 1
      fi
    done

    # Create minimal stub archives for optional deps that couldn't be fetched.
    # A stub is a valid Helm chart containing only Chart.yaml — sufficient for
    # helm package to succeed. Stubs are safe to ship in the umbrella tarball
    # because the features are condition-disabled (elasticmq.enabled=false).
    local stub_tmpdir
    stub_tmpdir="$(mktemp -d)"
    for dep_name in elasticmq redis; do
      if ! ls "$charts_cache/$dep_name-"*.tgz &>/dev/null; then
        local dep_dir="$stub_tmpdir/$dep_name"
        mkdir -p "$dep_dir"
        cat > "$dep_dir/Chart.yaml" <<STUB
apiVersion: v2
name: $dep_name
version: 0.0.0
description: Stub chart — replace with a real chart by running helm dep update after adding the repository.
STUB
        helm package "$dep_dir" --destination "$charts_cache" >/dev/null
        echo "INFO: Created stub for $dep_name (condition-disabled by default)" >&2
      fi
    done
    rm -rf "$stub_tmpdir"
  fi

  echo "Packaging $UMBRELLA_CHART ..."
  helm package "$chart_dir" \
    --version "$VERSION" \
    --destination "$PACKAGE_DIR"

  # Clean up copied tarballs from charts/ (only keep the lockfile)
  for chart in "${SUB_CHARTS[@]}"; do
    rm -f "$charts_cache/$chart-"*.tgz
  done
}

# ---- push -------------------------------------------------------------------
push_chart() {
  local chart="$1"
  local tarball
  tarball="$(ls "$PACKAGE_DIR/$chart-"*.tgz 2>/dev/null | head -1)"

  if [[ -z "$tarball" ]]; then
    echo "ERROR: packaged tarball not found for $chart in $PACKAGE_DIR" >&2
    exit 1
  fi

  local dest="oci://$REGISTRY"
  echo "Pushing $tarball → $dest ..."
  if [[ "$DRY_RUN" == true ]]; then
    echo "  [dry-run] helm push $tarball $dest"
  else
    helm push "$tarball" "$dest"
  fi
}

# ---- summary ----------------------------------------------------------------
print_summary() {
  echo ""
  echo "Charts packaged:"
  ls -1 "$PACKAGE_DIR"/*.tgz | while read -r f; do
    echo "  $(basename "$f")"
  done

  if [[ "$DRY_RUN" == false ]]; then
    echo ""
    echo "Published to $REGISTRY:"
    for chart in "${SUB_CHARTS[@]}" "$UMBRELLA_CHART"; do
      echo "  oci://$REGISTRY/$chart:$VERSION"
    done
    echo ""
    echo "Install example (CRD-first):"
    echo "  helm install dcore-crds oci://$REGISTRY/distributed-core-crds --version $VERSION"
    echo "  helm install dcore-operator oci://$REGISTRY/distributed-core-operator --version $VERSION"
    echo "  helm install dcore-dashboard oci://$REGISTRY/distributed-core-dashboard --version $VERSION"
    echo ""
    echo "Or install the umbrella chart:"
    echo "  helm install dcore oci://$REGISTRY/distributed-core --version $VERSION"
  fi
}

# ---- cleanup on exit --------------------------------------------------------
cleanup() {
  rm -rf "$PACKAGE_DIR"
}
trap cleanup EXIT

# ---- main -------------------------------------------------------------------
echo "distributed-core helm-release v$VERSION → $REGISTRY"
echo "Package dir: $PACKAGE_DIR"
[[ "$DRY_RUN"        == true ]] && echo "  (dry-run: charts will be packaged but not pushed)"
[[ "$SKIP_UMBRELLA"  == true ]] && echo "  (skip-umbrella: umbrella chart will not be packaged)"
echo ""

if [[ "$SKIP_LOGIN" == false ]]; then
  login_registry
fi

for chart in "${SUB_CHARTS[@]}"; do
  package_chart "$chart"
done

if [[ "$SKIP_UMBRELLA" == false ]]; then
  package_umbrella
  PUSH_CHARTS=("${SUB_CHARTS[@]}" "$UMBRELLA_CHART")
else
  PUSH_CHARTS=("${SUB_CHARTS[@]}")
fi

if [[ "$DRY_RUN" == false ]]; then
  for chart in "${PUSH_CHARTS[@]}"; do
    push_chart "$chart"
  done
fi

print_summary

echo ""
echo "Done."

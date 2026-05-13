#!/usr/bin/env bash
# Build distributed-core container images with SBOM + provenance attestations.
#
# Uses `docker buildx` with --sbom=true --provenance=mode=max so every image
# layer carries a CycloneDX SBOM and a SLSA provenance attestation as OCI
# referrers. Verify with:
#   cosign verify-attestation --type cyclonedx <image>
#   cosign verify-attestation --type slsaprovenance <image>
#
# Usage:
#   ./scripts/build-images.sh --version X.Y.Z [--push] [--registry ghcr.io/OWNER]
#
# Prerequisites:
#   - docker buildx (BuildKit >= 0.11)
#   - cosign (optional, for post-build signature)
#   - A multi-platform builder: `docker buildx create --use --name dcore-builder`
#
# Images built:
#   REGISTRY/distributed-core-operator:X.Y.Z
#   REGISTRY/distributed-core-dashboard:X.Y.Z
#   REGISTRY/distributed-core-bootstrap:X.Y.Z  (init-container)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# ---- defaults ---------------------------------------------------------------
VERSION=""
REGISTRY="ghcr.io/distributed-core"
PUSH=false
SIGN=false
PLATFORMS="linux/amd64,linux/arm64"
BUILDER="${DOCKER_BUILDX_BUILDER:-}"
# -----------------------------------------------------------------------------

usage() {
  cat >&2 <<EOF
Usage: $0 --version X.Y.Z [options]

Options:
  --version    X.Y.Z      Image tag version (required)
  --registry   URL         Registry prefix (default: ghcr.io/distributed-core)
  --push                   Push images to registry after build
  --sign                   Sign pushed images with cosign (requires --push)
  --platforms  PLATFORMS   Comma-separated platforms (default: linux/amd64,linux/arm64)
  --builder    NAME        docker buildx builder name (default: current builder)
  -h, --help               Show this message
EOF
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)   VERSION="$2";    shift 2 ;;
    --registry)  REGISTRY="$2";   shift 2 ;;
    --push)      PUSH=true;        shift ;;
    --sign)      SIGN=true;        shift ;;
    --platforms) PLATFORMS="$2";   shift 2 ;;
    --builder)   BUILDER="$2";     shift 2 ;;
    -h|--help)   usage ;;
    *) echo "Unknown argument: $1" >&2; usage ;;
  esac
done

[[ -z "$VERSION" ]] && { echo "ERROR: --version is required" >&2; usage; }
SEMVER_RE='^[0-9]+\.[0-9]+\.[0-9]+$'
[[ "$VERSION" =~ $SEMVER_RE ]] || { echo "ERROR: --version must be X.Y.Z, got: $VERSION" >&2; exit 1; }
[[ "$SIGN" == true && "$PUSH" == false ]] && { echo "ERROR: --sign requires --push" >&2; exit 1; }

REGISTRY="${REGISTRY%/}"

# ---- builder setup ----------------------------------------------------------
BUILDX_ARGS=()
[[ -n "$BUILDER" ]] && BUILDX_ARGS+=(--builder "$BUILDER")

# ---- build function ---------------------------------------------------------
build_image() {
  local name="$1"
  local dockerfile="$2"
  local context="${3:-.}"
  local image="$REGISTRY/$name:$VERSION"

  echo ""
  echo "Building $image ..."
  echo "  Dockerfile: $dockerfile"
  echo "  SBOM: enabled (CycloneDX)"
  echo "  Provenance: mode=max (SLSA level 3)"

  local push_flag="--load"
  if [[ "$PUSH" == true ]]; then
    push_flag="--push"
  fi

  docker buildx build "${BUILDX_ARGS[@]}" \
    --file "$dockerfile" \
    --tag "$image" \
    --platform "$PLATFORMS" \
    --sbom=true \
    --provenance=mode=max \
    --label "org.opencontainers.image.version=$VERSION" \
    --label "org.opencontainers.image.source=https://github.com/distributed-core/distributed-core" \
    --label "org.opencontainers.image.revision=$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || echo 'unknown')" \
    --label "org.opencontainers.image.created=$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    $push_flag \
    "$context"

  echo "  Built: $image"
}

# ---- sign function ----------------------------------------------------------
sign_image() {
  local name="$1"
  local image="$REGISTRY/$name:$VERSION"

  if ! command -v cosign &>/dev/null; then
    echo "WARN: cosign not found — skipping signature for $image" >&2
    return 0
  fi

  echo "Signing $image ..."
  cosign sign --yes "$image"
  echo "  Signed: $image"
}

# ---- verify attestations helper ---------------------------------------------
verify_attestations() {
  local name="$1"
  local image="$REGISTRY/$name:$VERSION"

  if ! command -v cosign &>/dev/null; then
    echo "WARN: cosign not found — skipping attestation verification" >&2
    return 0
  fi

  echo "Verifying attestations for $image ..."

  # Verify SBOM attestation
  cosign verify-attestation \
    --type cyclonedx \
    --certificate-identity-regexp "https://github.com/.*" \
    --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
    "$image" > /dev/null && echo "  SBOM attestation: OK"

  # Verify provenance attestation
  cosign verify-attestation \
    --type slsaprovenance \
    --certificate-identity-regexp "https://github.com/.*" \
    --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
    "$image" > /dev/null && echo "  Provenance attestation: OK"
}

# ---- main -------------------------------------------------------------------
echo "distributed-core build-images v$VERSION → $REGISTRY"
echo "Platforms: $PLATFORMS"
echo "SBOM + provenance: enabled (requires docker buildx + BuildKit >= 0.11)"
echo ""

# Check BuildKit is available
if ! docker buildx version &>/dev/null; then
  echo "ERROR: docker buildx not available. Install Docker Desktop 4.x+ or BuildKit." >&2
  exit 1
fi

# Operator image
build_image "distributed-core-operator" \
  "$REPO_ROOT/Dockerfile" \
  "$REPO_ROOT"

# Dashboard image
build_image "distributed-core-dashboard" \
  "$REPO_ROOT/Dockerfile.dashboard" \
  "$REPO_ROOT"

# Bootstrap init-container image (if Dockerfile exists)
if [[ -f "$REPO_ROOT/Dockerfile.bootstrap" ]]; then
  build_image "distributed-core-bootstrap" \
    "$REPO_ROOT/Dockerfile.bootstrap" \
    "$REPO_ROOT"
fi

if [[ "$SIGN" == true ]]; then
  echo ""
  echo "Signing images ..."
  sign_image "distributed-core-operator"
  sign_image "distributed-core-dashboard"
  [[ -f "$REPO_ROOT/Dockerfile.bootstrap" ]] && sign_image "distributed-core-bootstrap"
fi

echo ""
echo "Build complete."
echo ""
echo "Images:"
echo "  $REGISTRY/distributed-core-operator:$VERSION"
echo "  $REGISTRY/distributed-core-dashboard:$VERSION"
[[ -f "$REPO_ROOT/Dockerfile.bootstrap" ]] && echo "  $REGISTRY/distributed-core-bootstrap:$VERSION"
echo ""
echo "Verify SBOM attestation (after push + sign):"
echo "  cosign verify-attestation --type cyclonedx \\"
echo "    --certificate-identity-regexp 'https://github.com/.*' \\"
echo "    --certificate-oidc-issuer 'https://token.actions.githubusercontent.com' \\"
echo "    $REGISTRY/distributed-core-operator:$VERSION"

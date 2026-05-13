#!/usr/bin/env bash
# build-dashboard.sh — multi-arch Docker build + push for the dashboard image.
#
# Usage:
#   ./scripts/docker/build-dashboard.sh [TAG]
#
# TAG defaults to the current git short SHA.
# Set REGISTRY to override the image registry (default: ghcr.io/distributed-core).
# Set PUSH=0 to build without pushing (useful for local smoke tests).
#
# The dashboard build runs `npm run build` inside the container so the static
# assets are embedded in the image. The resulting container exposes port 9000.
#
# Example — CI release build:
#   REGISTRY=ghcr.io/my-org ./scripts/docker/build-dashboard.sh v1.2.3

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

REGISTRY="${REGISTRY:-ghcr.io/distributed-core}"
TAG="${1:-$(git -C "${REPO_ROOT}" rev-parse --short HEAD)}"
IMAGE="${REGISTRY}/dashboard:${TAG}"
LATEST="${REGISTRY}/dashboard:latest"
PUSH="${PUSH:-1}"
BUILD_DATE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
GIT_COMMIT="$(git -C "${REPO_ROOT}" rev-parse HEAD)"

echo "[build-dashboard] image=${IMAGE}"
echo "[build-dashboard] platforms=linux/amd64,linux/arm64"
echo "[build-dashboard] push=${PUSH}"

PUSH_FLAG=""
if [[ "${PUSH}" == "1" ]]; then
  PUSH_FLAG="--push"
else
  PUSH_FLAG="--load"
fi

docker buildx build \
  --platform linux/amd64,linux/arm64 \
  --file "${REPO_ROOT}/Dockerfile" \
  --tag "${IMAGE}" \
  --tag "${LATEST}" \
  --build-arg BUILD_DATE="${BUILD_DATE}" \
  --build-arg GIT_COMMIT="${GIT_COMMIT}" \
  --provenance=true \
  --sbom=true \
  ${PUSH_FLAG} \
  "${REPO_ROOT}"

echo "[build-dashboard] done — ${IMAGE}"

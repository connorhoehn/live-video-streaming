#!/usr/bin/env bash
# build-operator.sh — multi-arch Docker build + push for the operator image.
#
# Usage:
#   ./scripts/docker/build-operator.sh [TAG]
#
# TAG defaults to the current git short SHA.
# Set REGISTRY to override the image registry (default: ghcr.io/distributed-core).
# Set PUSH=0 to build without pushing (useful for local smoke tests).
#
# Prerequisites:
#   - docker buildx with a builder that supports linux/amd64 + linux/arm64
#   - docker login ghcr.io (or your registry)
#
# Example — CI release build:
#   REGISTRY=ghcr.io/my-org ./scripts/docker/build-operator.sh v1.2.3

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

REGISTRY="${REGISTRY:-ghcr.io/distributed-core}"
TAG="${1:-$(git -C "${REPO_ROOT}" rev-parse --short HEAD)}"
IMAGE="${REGISTRY}/operator:${TAG}"
LATEST="${REGISTRY}/operator:latest"
PUSH="${PUSH:-1}"
BUILD_DATE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
GIT_COMMIT="$(git -C "${REPO_ROOT}" rev-parse HEAD)"

echo "[build-operator] image=${IMAGE}"
echo "[build-operator] platforms=linux/amd64,linux/arm64"
echo "[build-operator] push=${PUSH}"

PUSH_FLAG=""
if [[ "${PUSH}" == "1" ]]; then
  PUSH_FLAG="--push"
else
  PUSH_FLAG="--load"  # load into local Docker daemon (single arch only)
fi

docker buildx build \
  --platform linux/amd64,linux/arm64 \
  --file "${REPO_ROOT}/Dockerfile.operator" \
  --tag "${IMAGE}" \
  --tag "${LATEST}" \
  --build-arg BUILD_DATE="${BUILD_DATE}" \
  --build-arg GIT_COMMIT="${GIT_COMMIT}" \
  --provenance=true \
  --sbom=true \
  ${PUSH_FLAG} \
  "${REPO_ROOT}"

echo "[build-operator] done — ${IMAGE}"

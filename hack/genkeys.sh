#!/usr/bin/env bash
# Generate an RS256 keypair and install it as the `jwt-keys` Kubernetes
# Secret in the live-streaming namespace. The SFU's auth code reads from
# /etc/jwt-keys/{private,public}.pem (see src/auth/keys.js:10-87) and falls
# back to ephemeral per-pod keys when the mount is absent — that fallback
# is fine for single-pod local dev, but breaks any multi-replica deployment
# (headless Service + per-pod ephemeral keys = 403s when DNS round-robins).
#
# This script is intentionally NOT cert-manager-driven (unlike dtls-cert).
# Symmetric RSA signing keys have no expiry-rotation requirement at this
# stage, so a hand-managed Secret keeps the dependency surface small.
# Rotation will land later — see roadmap (Phase 3 leader-elected workers).
#
#   hack/genkeys.sh            # generate keypair locally and apply Secret
#   hack/genkeys.sh --dry-run  # print kubectl command without applying
#   hack/genkeys.sh --print    # print the keypair to stdout and exit

set -euo pipefail

NAMESPACE="${NAMESPACE:-live-streaming}"
SECRET_NAME="${SECRET_NAME:-jwt-keys}"
KEY_BITS="${KEY_BITS:-2048}"

MODE="apply"
case "${1:-apply}" in
  apply|"") MODE="apply" ;;
  --dry-run) MODE="dry-run" ;;
  --print)   MODE="print"  ;;
  -h|--help)
    sed -n '2,/^set/p' "$0" | sed -n 's/^# \?//p' | sed '/^set/d'
    exit 0
    ;;
  *) echo "unknown option: $1 (expected: apply | --dry-run | --print)" >&2; exit 1 ;;
esac

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

openssl genrsa -out "$tmp/private.pem" "$KEY_BITS" 2>/dev/null
openssl rsa -in "$tmp/private.pem" -pubout -out "$tmp/public.pem" 2>/dev/null

if [ "$MODE" = "print" ]; then
  echo "--- private.pem ---"
  cat "$tmp/private.pem"
  echo "--- public.pem ---"
  cat "$tmp/public.pem"
  exit 0
fi

if [ "$MODE" = "dry-run" ]; then
  echo "Would run:"
  echo "  kubectl create secret generic $SECRET_NAME \\"
  echo "    --namespace=$NAMESPACE \\"
  echo "    --from-file=private.pem=<generated> \\"
  echo "    --from-file=public.pem=<generated> \\"
  echo "    --dry-run=client -o yaml | kubectl apply -f -"
  exit 0
fi

kubectl create secret generic "$SECRET_NAME" \
  --namespace="$NAMESPACE" \
  --from-file=private.pem="$tmp/private.pem" \
  --from-file=public.pem="$tmp/public.pem" \
  --dry-run=client -o yaml \
  | kubectl apply -f -

echo
echo "Secret '$SECRET_NAME' applied to namespace '$NAMESPACE'."
echo "Rollout the SFU pods so they pick up the mount:"
echo "  kubectl rollout restart statefulset/sfu -n $NAMESPACE"

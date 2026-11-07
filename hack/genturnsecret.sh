#!/usr/bin/env bash
# Create the `turn-shared-secret` Secret coturn and the SFU share.
#
# coturn runs in `use-auth-secret` mode (k8s/base/coturn.yaml) and the SFU's
# GET /api/ice-servers mints time-limited credentials from the same value
# (LVS_TURN_STATIC_SECRET). Nothing is committed: every environment gets its
# own random secret. coturn refuses to start without it.
#
#   hack/genturnsecret.sh             # create if absent (idempotent)
#   hack/genturnsecret.sh --rotate    # replace, then restart coturn + sfu
#   hack/genturnsecret.sh --dry-run   # print the kubectl command only
#
# Rotation invalidates credentials already handed out; browsers pick up new
# ones on their next /api/ice-servers call.

set -euo pipefail

NAMESPACE="${NAMESPACE:-live-streaming}"
SECRET_NAME="${SECRET_NAME:-turn-shared-secret}"
MODE="${1:-create}"

case "$MODE" in
  create|--rotate|--dry-run) ;;
  -h|--help) sed -n '2,/^set/p' "$0" | sed -n 's/^# \{0,1\}//p' | sed '/^set/d'; exit 0 ;;
  *) echo "unknown option: $MODE (expected: --rotate | --dry-run)" >&2; exit 1 ;;
esac

if [ "$MODE" = "--dry-run" ]; then
  echo "kubectl create secret generic $SECRET_NAME --namespace=$NAMESPACE \\"
  echo "  --from-literal=secret=\"\$(openssl rand -hex 32)\" --dry-run=client -o yaml | kubectl apply -f -"
  exit 0
fi

if [ "$MODE" = "create" ] && kubectl get secret "$SECRET_NAME" --namespace="$NAMESPACE" >/dev/null 2>&1; then
  echo "Secret '$SECRET_NAME' already exists in '$NAMESPACE' (use --rotate to replace it)."
  exit 0
fi

kubectl create namespace "$NAMESPACE" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl create secret generic "$SECRET_NAME" \
  --namespace="$NAMESPACE" \
  --from-literal=secret="$(openssl rand -hex 32)" \
  --dry-run=client -o yaml \
  | kubectl apply -f -

if [ "$MODE" = "--rotate" ]; then
  kubectl rollout restart deployment/coturn statefulset/sfu --namespace="$NAMESPACE"
fi
echo "Secret '$SECRET_NAME' applied to namespace '$NAMESPACE'."

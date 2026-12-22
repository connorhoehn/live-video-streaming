#!/usr/bin/env bash
# Generate a random admin token and install it as the `admin-token`
# Kubernetes Secret in the live-streaming namespace. The token is used by
# Bearer-gated routes under /api/admin/* (see src/api/admin/cleanup.js,
# src/api/admin/channels.js).
#
# The SFU pods read it as ADMIN_TOKEN and do not start without the Secret;
# Prometheus uses it to scrape. The channel reaper runs inside the SFU
# (src/workers/channel-reaper.js) and needs no token.
#
# Companion to hack/genkeys.sh (which provisions the RS256 JWT keypair). Same
# pattern: hand-managed Secret, no cert-manager — these are short, opaque
# values that don't warrant automation.
#
#   hack/genadmin.sh            # generate token + apply Secret
#   hack/genadmin.sh --dry-run  # print kubectl command without applying
#   hack/genadmin.sh --print    # print the token to stdout and exit

set -euo pipefail

NAMESPACE="${NAMESPACE:-live-streaming}"
SECRET_NAME="${SECRET_NAME:-admin-token}"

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

# 32 bytes of url-safe randomness → 43 chars. Enough entropy that nobody's
# guessing it; short enough to paste into a curl by hand.
TOKEN="$(openssl rand -base64 32 | tr -d '=+/' | cut -c1-43)"

if [ "$MODE" = "print" ]; then
  echo "$TOKEN"
  exit 0
fi

if [ "$MODE" = "dry-run" ]; then
  echo "Would run:"
  echo "  kubectl create secret generic $SECRET_NAME \\"
  echo "    --namespace=$NAMESPACE \\"
  echo "    --from-literal=token=<random 32-byte b64> \\"
  echo "    --dry-run=client -o yaml | kubectl apply -f -"
  exit 0
fi

kubectl create secret generic "$SECRET_NAME" \
  --namespace="$NAMESPACE" \
  --from-literal=token="$TOKEN" \
  --dry-run=client -o yaml \
  | kubectl apply -f -

echo
echo "Secret '$SECRET_NAME' applied to namespace '$NAMESPACE'."
echo "The SFU StatefulSet reads ADMIN_TOKEN from this Secret at pod start:"
echo "restart running pods to pick up a new token."
echo
echo "To verify the token (prunes up to one channel idle for over an hour):"
echo "  kubectl run admin-probe --rm -i --tty --image=curlimages/curl:8.10.1 --restart=Never -n $NAMESPACE -- \\"
echo "    -sS -X POST -H \"Authorization: Bearer $TOKEN\" \\"
echo "    http://sfu.live-streaming.svc.cluster.local:3001/api/admin/channels/prune?olderThanSec=3600&limit=1"

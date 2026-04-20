#!/usr/bin/env bash
# CloudWatch exporter validation (Phase G4):
#   1. set CLOUDWATCH_NAMESPACE=Test/Local on the sfu StatefulSet
#   2. wait 30s for sfu-0 to roll
#   3. grep sfu-0 logs for "CloudWatch exporter started"
#   4. unset env (clean up)
# Note: only verifies the exporter starts — no real CloudWatch push (no AWS creds in cluster).
set -euo pipefail

NS=live-streaming
STS=sfu
SFU0=sfu-0
NAMESPACE=Test/Local

cleanup() {
  echo
  echo "=== cleanup: unset CLOUDWATCH_NAMESPACE ==="
  kubectl -n "$NS" set env "sts/$STS" CLOUDWATCH_NAMESPACE- >/dev/null || true
}
trap cleanup EXIT

echo "=== 1. set CLOUDWATCH_NAMESPACE=$NAMESPACE on sts/$STS ==="
kubectl -n "$NS" set env "sts/$STS" "CLOUDWATCH_NAMESPACE=$NAMESPACE"

echo
echo "=== 2. wait 30s for sfu-0 to roll ==="
sleep 30

echo
echo "=== 3. wait for sfu-0 ready ==="
kubectl -n "$NS" wait --for=condition=ready "pod/$SFU0" --timeout=60s || true

echo
echo "=== 4. grep sfu-0 logs for 'CloudWatch exporter started' ==="
LOGS=$(kubectl -n "$NS" logs "$SFU0" --tail=500 2>&1 || true)
echo "$LOGS" | grep -E '\[CW\]' || echo "  (no [CW] lines found)"

if echo "$LOGS" | grep -q 'CloudWatch exporter started'; then
  echo
  echo "PASS: CloudWatch exporter started on $SFU0"
  exit 0
else
  echo
  echo "FAIL: did not find 'CloudWatch exporter started' in $SFU0 logs"
  exit 1
fi

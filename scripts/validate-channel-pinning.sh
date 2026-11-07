#!/usr/bin/env bash
# Phase 3: validate channel↔pod pinning.
#
# 1. Create a channel via curl to sfu-0.
# 2. WHIP POST an SDP to sfu-0 to claim ownership.
# 3. Hit sfu-1/api/channels/<arn>/whip/<id> with a DELETE — assert 307 Location
#    contains "proxy/sfu-0".
# 4. Verify channel:owner:<arn> in Redis == "sfu-0".
set -euo pipefail

NS=${NS:-live-streaming}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"

cleanup() {
  if [ -n "${ARN:-}" ] && [ -n "${SFU0_IP:-}" ] && [ -n "${TESTER:-}" ]; then
    ARN_ENC_C=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
    kubectl -n "$NS" exec "$TESTER" -- \
      curl -sS -X DELETE "http://$SFU0_IP:3001/api/channels/$ARN_ENC_C" -o /dev/null 2>/dev/null || true
  fi
}
trap cleanup EXIT

TESTER=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}')
SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}')
SFU1_IP=$(kubectl -n "$NS" get pod sfu-1 -o jsonpath='{.status.podIP}')
REDIS_POD=$(kubectl -n "$NS" get pod -l app=redis -o jsonpath='{.items[0].metadata.name}')

echo "=== 1. create channel on sfu-0 ==="
CHAN=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"pinning-test"}')
ARN=$(echo "$CHAN" | jq -r '.arn')
KEY=$(echo "$CHAN" | jq -r '.streamKey')
ARN_ENC=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
echo "  arn=$ARN"

echo
echo "=== 2. WHIP POST to sfu-0 to claim ownership ==="
# A minimal valid-looking SDP offer. We don't need the WHIP to succeed — just
# the claim() call in the handler to fire before parsing blows up. To guarantee
# the claim lands, do a real push via ffmpeg in the background briefly.
kubectl -n "$NS" exec "$TESTER" -- /bin/sh -c "
  nohup ffmpeg -hide_banner -loglevel error -re -f lavfi -i 'testsrc=size=320x240:rate=15' \
    -c:v libvpx -b:v 500k -deadline realtime \
    -f whip -authorization '$KEY' \
    'http://$SFU0_IP:3001/api/channels/$ARN_ENC/whip' \
    >/tmp/pinning-whip.log 2>&1 &
  echo ok
"
# give the claim() a moment to land in Redis
for i in 1 2 3 4 5; do
  OWNER=$(kubectl -n "$NS" exec "$REDIS_POD" -- redis-cli GET "channel:owner:$ARN" 2>/dev/null | tr -d '\r')
  if [ -n "$OWNER" ]; then break; fi
  sleep 1
done
echo "  redis owner = '$OWNER'"

echo
echo "=== 3. verify owner in Redis == sfu-0 ==="
if [ "$OWNER" != "sfu-0" ]; then
  echo "FAIL: expected sfu-0, got '$OWNER'" >&2
  exit 1
fi
echo "  OK"

echo
echo "=== 4. DELETE via sfu-1 should 307 with proxy/sfu-0 Location ==="
# Use a DELETE against an ARN-scoped path; the transport id doesn't matter
# because the redirect middleware runs before the handler.
RESP=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -i -X DELETE \
  "http://$SFU1_IP:3001/api/channels/$ARN_ENC/whip/fake-transport-id" \
  -H "Authorization: Bearer $ADMIN_TOKEN")
echo "$RESP" | head -20
STATUS=$(echo "$RESP" | head -1 | awk '{print $2}')
LOCATION=$(echo "$RESP" | awk 'BEGIN{IGNORECASE=1}/^Location:/{print $2}' | tr -d '\r')
if [ "$STATUS" != "307" ]; then
  echo "FAIL: expected 307, got $STATUS" >&2
  exit 1
fi
case "$LOCATION" in
  */proxy/sfu-0/*) echo "  OK — Location=$LOCATION" ;;
  *) echo "FAIL: Location does not contain proxy/sfu-0: $LOCATION" >&2; exit 1 ;;
esac

echo
echo "=== ALL CHECKS PASSED ==="

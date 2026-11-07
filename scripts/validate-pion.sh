#!/usr/bin/env bash
# C1: Pion WHIP publish on sfu-0 → cross-pod fan-out → Pion WHEP subscribe on sfu-1
set -euo pipefail

NS=live-streaming
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"
# Delete test channel on exit so it does not pollute the admin UI.
cleanup_channel() {
  if [ -n "${ARN:-}" ] && [ -n "${SFU0_IP:-}" ]; then
    ARN_ENC_C=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
    TESTER_C=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null)
    [ -n "$TESTER_C" ] && kubectl -n "$NS" exec "$TESTER_C" -- \
      curl -sS -X DELETE "http://$SFU0_IP:3001/api/channels/$ARN_ENC_C" -o /dev/null 2>/dev/null || true
  fi
}
trap cleanup_channel EXIT

WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}')
SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}')
SFU1_IP=$(kubectl -n "$NS" get pod sfu-1 -o jsonpath='{.status.podIP}')
echo "wcli=$WCLI  sfu-0=$SFU0_IP  sfu-1=$SFU1_IP"

echo
echo "=== 1. create channel on sfu-0 ==="
CHAN=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
-H 'Content-Type: application/json' -d '{"name":"pion-test"}')
echo "  $CHAN"
ARN=$(echo "$CHAN" | jq -r '.arn')
KEY=$(echo "$CHAN" | jq -r '.streamKey')
ARN_ENC=$(printf '%s' "$ARN" | jq -sRr @uri)

echo
echo "=== 2. generate test.ivf via ffmpeg in wcli pod ==="
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  ffmpeg -hide_banner -loglevel error -y -f lavfi -i testsrc=size=320x240:rate=15 \
    -t 15 -c:v libvpx -b:v 600k -deadline realtime /tmp/test.ivf
  ls -l /tmp/test.ivf
"

echo
echo "=== 3. start wcli publish (background) → sfu-0 WHIP ==="
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  nohup wcli publish --url 'http://$SFU0_IP:3001/api/channels/$ARN_ENC/whip' \
    --stream-key '$KEY' --file /tmp/test.ivf >/tmp/pub.log 2>&1 &
"

echo
echo "=== 4. wait 5s for handshake + fan-out ==="
sleep 5

echo
echo "=== 5. confirm producer + cross-pod piped producer ==="
echo "  sfu-0 producers:"
kubectl -n "$NS" exec "$WCLI" -- curl -sS "http://$SFU0_IP:3001/api/channels/$ARN_ENC/producers" | jq .
echo "  sfu-1 piped producers:"
kubectl -n "$NS" exec "$WCLI" -- curl -sS "http://$SFU1_IP:3001/api/mesh/pipe/producers" | jq .

echo
echo "=== 6. wcli subscribe on sfu-1 WHEP (8s) ==="
SUB_OUT=$(kubectl -n "$NS" exec "$WCLI" -- wcli subscribe \
  --url "http://$SFU1_IP:3001/api/channels/$ARN_ENC/whep" \
  --duration 8s 2>&1 || true)
echo "$SUB_OUT"

echo
echo "=== 7. publisher log tail ==="
kubectl -n "$NS" exec "$WCLI" -- tail -20 /tmp/pub.log 2>/dev/null || true

echo
echo "=== sfu logs ==="
for i in 0 1; do
  echo "--- sfu-$i recent WHIP/WHEP/MESH ---"
  kubectl -n "$NS" logs sfu-$i --tail=300 2>&1 | grep -E '\[WHIP\]|\[WHEP\]|\[MESH\]|\[CHAN\]|error|Error' | tail -25 || true
done

VID_PKTS=$(echo "$SUB_OUT" | grep -oE 'kind=video packets=[0-9]+' | grep -oE '[0-9]+$' || echo 0)
echo
if [ "${VID_PKTS:-0}" -gt 0 ]; then
  echo "✅ PION WHIP→WHEP OK — $VID_PKTS video packets received cross-pod"
  exit 0
else
  echo "❌ PION WHIP→WHEP FAILED — 0 video packets"
  exit 1
fi

#!/usr/bin/env bash
# End-to-end: create channel → ffmpeg RTMP push → assert local + piped producers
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

TESTER=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}')
SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}')
SFU1_IP=$(kubectl -n "$NS" get pod sfu-1 -o jsonpath='{.status.podIP}')

echo "=== 1. create channel on sfu-0 ==="
CHAN=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
-H 'Content-Type: application/json' -d '{"name":"rtmp-test"}')
echo "  $CHAN"
ARN=$(echo "$CHAN" | jq -r '.arn')
KEY=$(echo "$CHAN" | jq -r '.streamKey')
ARN_ENC=$(printf '%s' "$ARN" | jq -sRr @uri)
echo "  arn=$ARN  key=$KEY"

echo
echo "=== 2. ffmpeg RTMP push to sfu-0:1935 ==="
kubectl -n "$NS" exec "$TESTER" -- /bin/sh -c "
  nohup ffmpeg -hide_banner -loglevel info -re \
    -f lavfi -i 'testsrc=size=320x240:rate=15' \
    -f lavfi -i 'sine=frequency=440:sample_rate=48000' \
    -c:v libx264 -preset veryfast -tune zerolatency -b:v 800k -g 30 \
    -c:a aac -b:a 64k -ar 48000 -ac 2 \
    -f flv 'rtmp://$SFU0_IP:1935/live/$KEY' \
    >/tmp/rtmp.log 2>&1 &
"

echo
echo "=== 3. wait 5s for RTMP handshake + ffmpeg subprocess + fan-out ==="
sleep 5

echo
echo "=== 4. local producers on sfu-0 ==="
LOCAL=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS "http://$SFU0_IP:3001/api/channels/$ARN_ENC/producers")
echo "  $LOCAL"
LOCAL_COUNT=$(echo "$LOCAL" | jq 'length')

echo
echo "=== 5. piped producers on sfu-1 ==="
PIPED=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS "http://$SFU1_IP:3001/api/mesh/pipe/producers")
echo "  $PIPED"
PIPED_COUNT=$(echo "$PIPED" | jq 'keys | length')

echo
echo "=== rtmp.log (tail) ==="
kubectl -n "$NS" exec "$TESTER" -- tail -20 /tmp/rtmp.log 2>/dev/null || true

echo
echo "=== sfu-0 RTMP logs ==="
kubectl -n "$NS" logs sfu-0 --tail=200 2>&1 | grep -E '\[RTMP|\[MESH\]|\[CHAN\]' | tail -30 || true

echo
PASS=true
if [ "$LOCAL_COUNT" -lt 1 ]; then
  echo "❌ FAIL: expected ≥1 local producer on sfu-0, got $LOCAL_COUNT"
  PASS=false
fi
if [ "$PIPED_COUNT" -lt 1 ]; then
  echo "❌ FAIL: expected ≥1 piped producer on sfu-1, got $PIPED_COUNT"
  PASS=false
fi
if $PASS; then
  echo "✅ RTMP ingest OK — $LOCAL_COUNT local on sfu-0, $PIPED_COUNT piped on sfu-1"
else
  exit 1
fi

#!/usr/bin/env bash
# End-to-end: create channel → /api/test/ingest on sfu-0 → POST /api/channels/:arn/taps
# with destination=rtp → assert socat dump on tester pod accumulates RTP bytes.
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

ROOM_PREFIX="tap-$(date +%s)"
PARTICIPANT_ID="ffmpeg-$RANDOM"
DUMP_FILE=/tmp/tap.dump
RECV_PORT=5006
DURATION=8

TESTER_POD=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}')
TESTER_IP=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].status.podIP}')
SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}')

echo "tester=$TESTER_POD ($TESTER_IP)  sfu-0=$SFU0_IP  port=$RECV_PORT"

echo
echo "=== 1. create channel on sfu-0 ==="
CHAN=$(kubectl -n "$NS" exec "$TESTER_POD" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
-H 'Content-Type: application/json' -d '{"name":"tap-test"}')
echo "  $CHAN"
ARN=$(echo "$CHAN" | jq -r '.arn')
KEY=$(echo "$CHAN" | jq -r '.streamKey')
ARN_ENC=$(printf '%s' "$ARN" | jq -sRr @uri)
echo "  arn=$ARN  key=$KEY"

echo
echo "=== 2. start UDP packet dumper on tester (port $RECV_PORT, ${DURATION}s window) ==="
kubectl -n "$NS" exec "$TESTER_POD" -- /bin/sh -c "rm -f $DUMP_FILE; nohup timeout $((DURATION+5)) socat -u UDP4-RECV:$RECV_PORT,reuseaddr OPEN:$DUMP_FILE,creat,trunc,wronly >/dev/null 2>&1 &"
sleep 1

echo
echo "=== 3. POST /api/test/ingest (use ARN as roomId so taps see the producer) ==="
INGEST=$(kubectl -n "$NS" exec "$TESTER_POD" -- curl -sS -X POST "http://$SFU0_IP:3001/api/test/ingest" \
  -H 'Content-Type: application/json' \
  -d "{\"roomId\":\"$ARN\",\"participantId\":\"$PARTICIPANT_ID\"}")
echo "  $INGEST"
INGEST_PORT=$(echo "$INGEST" | jq -r '.rtpPort')
INGEST_PRODUCER=$(echo "$INGEST" | jq -r '.producerId')
echo "  ingest port=$INGEST_PORT producerId=$INGEST_PRODUCER"

echo
echo "=== 4. start ffmpeg sender on tester → sfu-0:$INGEST_PORT (background) ==="
kubectl -n "$NS" exec "$TESTER_POD" -- /bin/sh -c "
ffmpeg -hide_banner -loglevel warning -re -f lavfi -i testsrc=size=320x240:rate=15 \
  -c:v libvpx -b:v 500k -deadline realtime -ssrc 11111111 -payload_type 100 \
  -an -t $((DURATION+2)) -f rtp 'rtp://$SFU0_IP:$INGEST_PORT' >/tmp/tap-ffmpeg.log 2>&1 &
"

echo
echo "=== 5. wait 2s for first packets, then create tap (RTP → tester:$RECV_PORT) ==="
sleep 2
TAP=$(kubectl -n "$NS" exec "$TESTER_POD" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels/$ARN_ENC/taps" \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d "{\"kinds\":[\"video\"],\"destination\":{\"type\":\"rtp\",\"target\":\"$TESTER_IP:$RECV_PORT\"}}")
echo "  $TAP"
TAP_ID=$(echo "$TAP" | jq -r '.tapId')
if [ -z "$TAP_ID" ] || [ "$TAP_ID" = "null" ]; then
  echo "❌ tap creation failed"
  exit 1
fi

echo
echo "=== 6. wait ${DURATION}s for traffic ==="
sleep "$DURATION"

echo
echo "=== 7. dump file stats on tester ==="
kubectl -n "$NS" exec "$TESTER_POD" -- ls -l "$DUMP_FILE" || true
SIZE=$(kubectl -n "$NS" exec "$TESTER_POD" -- stat -c '%s' "$DUMP_FILE" 2>/dev/null || echo 0)
echo "  dump file bytes: $SIZE"

echo
echo "=== 8. list taps for channel ==="
kubectl -n "$NS" exec "$TESTER_POD" -- curl -sS "http://$SFU0_IP:3001/api/channels/$ARN_ENC/taps" || true

echo
echo "=== 9. cleanup: delete tap ==="
kubectl -n "$NS" exec "$TESTER_POD" -- curl -sS -X DELETE \
  -H "Authorization: Bearer $KEY" \
  "http://$SFU0_IP:3001/api/channels/$ARN_ENC/taps/$TAP_ID" -o /dev/null -w "  delete status=%{http_code}\n" || true

echo
echo "=== ffmpeg log tail ==="
kubectl -n "$NS" exec "$TESTER_POD" -- tail -10 /tmp/tap-ffmpeg.log 2>/dev/null || true

echo
echo "=== sfu-0 TAP logs ==="
kubectl -n "$NS" logs sfu-0 --tail=200 2>&1 | grep -E '\[TAP' | tail -20 || true

echo
if [ "$SIZE" -gt 1000 ]; then
  echo "✅ TAP OK — $SIZE bytes received on tester via RTP tap"
  exit 0
else
  echo "❌ TAP FAILED — only $SIZE bytes received"
  exit 1
fi

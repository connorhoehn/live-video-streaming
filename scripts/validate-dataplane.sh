#!/usr/bin/env bash
set -euo pipefail

NS=live-streaming
# Delete test channel on exit so it does not pollute the admin UI.
cleanup_channel() {
  if [ -n "${ARN:-}" ] && [ -n "${SFU0_IP:-}" ]; then
    ARN_ENC_C=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
    TESTER_C=$(kubectl -n "$NS" get pod -l app=tester -o jsonpath='{.items[0].metadata.name}' 2>/dev/null)
    [ -n "$TESTER_C" ] && kubectl -n "$NS" exec "$TESTER_C" -- \
      curl -sS -X DELETE "http://$SFU0_IP:3001/api/channels/$ARN_ENC_C" -o /dev/null 2>/dev/null || true
  fi
}
trap cleanup_channel EXIT

ROOM_ID="dp-$(date +%s)"
PARTICIPANT_ID="ffmpeg-$RANDOM"
DUMP_FILE=/tmp/egress.dump
RECV_PORT=5004
DURATION=10

TESTER_POD=$(kubectl -n "$NS" get pod -l app=tester -o jsonpath='{.items[0].metadata.name}')
TESTER_IP=$(kubectl -n "$NS" get pod -l app=tester -o jsonpath='{.items[0].status.podIP}')
SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}')
SFU1_IP=$(kubectl -n "$NS" get pod sfu-1 -o jsonpath='{.status.podIP}')

echo "tester=$TESTER_POD ($TESTER_IP)  sfu-0=$SFU0_IP  sfu-1=$SFU1_IP  room=$ROOM_ID"

echo
echo "=== 1. start UDP packet dumper on tester pod (port $RECV_PORT, ${DURATION}s) ==="
kubectl -n "$NS" exec "$TESTER_POD" -- /bin/sh -c "rm -f $DUMP_FILE; nohup timeout $((DURATION+5)) socat -u UDP4-RECV:$RECV_PORT,reuseaddr OPEN:$DUMP_FILE,creat,trunc,wronly >/dev/null 2>&1 &"
sleep 1

echo
echo "=== 2. POST /api/test/ingest on sfu-0 ==="
INGEST=$(kubectl -n "$NS" exec "$TESTER_POD" -- curl -sS -X POST "http://$SFU0_IP:3001/api/test/ingest" \
  -H 'Content-Type: application/json' \
  -d "{\"roomId\":\"$ROOM_ID\",\"participantId\":\"$PARTICIPANT_ID\"}")
echo "  $INGEST"
INGEST_PORT=$(echo "$INGEST" | jq -r '.rtpPort')
INGEST_PRODUCER=$(echo "$INGEST" | jq -r '.producerId')
echo "  ingest port=$INGEST_PORT producerId=$INGEST_PRODUCER"

echo
echo "=== 3. wait 3s for fan-out, then look up piped producerId on sfu-1 ==="
sleep 3
PIPED_JSON=$(kubectl -n "$NS" exec "$TESTER_POD" -- curl -sS "http://$SFU1_IP:3001/api/mesh/pipe/producers")
echo "  $PIPED_JSON"
PIPED_PRODUCER=$(echo "$PIPED_JSON" | jq -r "to_entries[] | select(.value.originalProducerId==\"$INGEST_PRODUCER\") | .key" | head -1)
echo "  piped producerId on sfu-1: $PIPED_PRODUCER"

if [ -z "$PIPED_PRODUCER" ] || [ "$PIPED_PRODUCER" = "null" ]; then
  echo "❌ no piped producer on sfu-1"
  exit 1
fi

echo
echo "=== 4. POST /api/test/egress on sfu-1 → tester $TESTER_IP:$RECV_PORT ==="
EGRESS=$(kubectl -n "$NS" exec "$TESTER_POD" -- curl -sS -X POST "http://$SFU1_IP:3001/api/test/egress" \
  -H 'Content-Type: application/json' \
  -d "{\"producerId\":\"$PIPED_PRODUCER\",\"targetIp\":\"$TESTER_IP\",\"targetPort\":$RECV_PORT}")
echo "  $EGRESS"

echo
echo "=== 5. start ffmpeg sender on tester → sfu-0 $SFU0_IP:$INGEST_PORT ==="
kubectl -n "$NS" exec "$TESTER_POD" -- /bin/sh -c "
ffmpeg -hide_banner -loglevel warning -re -f lavfi -i testsrc=size=320x240:rate=15 \
  -c:v libvpx -b:v 500k -deadline realtime -ssrc 11111111 -payload_type 100 \
  -an -t $((DURATION-2)) -f rtp 'rtp://$SFU0_IP:$INGEST_PORT' >/tmp/ffmpeg.log 2>&1 &
"

echo
echo "=== 6. wait ${DURATION}s for traffic ==="
sleep $((DURATION+2))

echo
echo "=== 7. dump file stats on tester ==="
kubectl -n "$NS" exec "$TESTER_POD" -- ls -l "$DUMP_FILE" || true
SIZE=$(kubectl -n "$NS" exec "$TESTER_POD" -- stat -c '%s' "$DUMP_FILE" 2>/dev/null || echo 0)
echo "  dump file bytes: $SIZE"

echo
echo "=== ffmpeg log tail ==="
kubectl -n "$NS" exec "$TESTER_POD" -- tail -20 /tmp/ffmpeg.log 2>/dev/null || true

echo
echo "=== recent SFU logs ==="
for i in 0 1; do
  echo "--- sfu-$i (last 20 MESH/TEST/error lines) ---"
  kubectl -n "$NS" logs sfu-$i --tail=300 2>&1 | grep -E '\[MESH\]|\[TEST\]|error|Error' | tail -20 || true
done

echo
if [ "$SIZE" -gt 1000 ]; then
  echo "✅ DATA PLANE OK — $SIZE bytes received on remote pod"
  exit 0
else
  echo "❌ DATA PLANE FAILED — only $SIZE bytes received"
  exit 1
fi

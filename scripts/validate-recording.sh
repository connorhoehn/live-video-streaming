#!/usr/bin/env bash
# End-to-end recording validation (Phase D4):
#   1. create channel with recordingConfiguration.enabled=true, destination=local
#   2. push RTP into sfu-0 via /api/test/ingest (recordingManager auto-starts)
#   3. wait ~10s for ffmpeg to capture
#   4. stop the sender → tick loop detects zero producers → stopRecording → MP4 finalized
#   5. assert MP4 exists in /tmp/recordings/<arn-safe>/ on sfu-0 with size > 0
set -euo pipefail

NS=live-streaming
TESTER=$(kubectl -n "$NS" get pod -l app=tester -o jsonpath='{.items[0].metadata.name}')
SFU0=sfu-0
SFU0_IP=$(kubectl -n "$NS" get pod $SFU0 -o jsonpath='{.status.podIP}')
PARTICIPANT_ID="rec-test-$RANDOM"

echo "=== 1. create channel with recording enabled ==="
CHAN=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H 'Content-Type: application/json' \
  -d '{"name":"rec-test","recordingConfiguration":{"enabled":true,"destination":"local"}}')
echo "  $CHAN"
ARN=$(echo "$CHAN" | jq -r '.arn')
ARN_ENC=$(printf '%s' "$ARN" | jq -sRr @uri)
ARN_SAFE=$(printf '%s' "$ARN" | tr -c 'a-zA-Z0-9._-' '_')
echo "  arn=$ARN  safe=$ARN_SAFE"

echo
echo "=== 2. POST /api/test/ingest (roomId=arn) ==="
INGEST=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -X POST "http://$SFU0_IP:3001/api/test/ingest" \
  -H 'Content-Type: application/json' \
  -d "{\"roomId\":\"$ARN\",\"participantId\":\"$PARTICIPANT_ID\"}")
echo "  $INGEST"
INGEST_PORT=$(echo "$INGEST" | jq -r '.rtpPort')

echo
echo "=== 3. start ffmpeg sender on tester (30s cap) → sfu-0:$INGEST_PORT ==="
kubectl -n "$NS" exec "$TESTER" -- /bin/sh -c "
  nohup ffmpeg -hide_banner -loglevel warning -re -f lavfi -i 'testsrc=size=320x240:rate=15' \
    -c:v libvpx -b:v 500k -deadline realtime -ssrc 11111111 -payload_type 100 \
    -an -t 30 -f rtp 'rtp://$SFU0_IP:$INGEST_PORT' >/tmp/rec-ingest.log 2>&1 &
"

echo
echo "=== 4. wait 10s for capture ==="
sleep 10

echo
echo "=== 5. stop the sender so producer count drops to 0 ==="
kubectl -n "$NS" exec "$TESTER" -- /bin/sh -c "pkill -f 'ffmpeg.*testsrc' || true"

echo
echo "=== 6. wait 5s for tick-loop to stopRecording + finalize MP4 ==="
sleep 5

echo
echo "=== 7. assert MP4 on sfu-0 in /tmp/recordings/$ARN_SAFE/ ==="
LISTING=$(kubectl -n "$NS" exec "$SFU0" -- /bin/sh -c "ls -la /tmp/recordings/$ARN_SAFE/ 2>/dev/null || true")
echo "$LISTING"
MP4=$(kubectl -n "$NS" exec "$SFU0" -- /bin/sh -c "ls /tmp/recordings/$ARN_SAFE/*.mp4 2>/dev/null | head -1" || true)

echo
echo "=== 8. recordings list from API ==="
kubectl -n "$NS" exec "$TESTER" -- curl -sS "http://$SFU0_IP:3001/api/channels/$ARN_ENC/recordings" | jq . || true

echo
echo "=== sfu-0 [REC] logs ==="
kubectl -n "$NS" logs "$SFU0" --tail=200 2>&1 | grep -E '\[REC' | tail -30 || true

if [ -z "$MP4" ]; then
  echo "FAIL: no MP4 file found in /tmp/recordings/$ARN_SAFE/"
  exit 1
fi

SIZE=$(kubectl -n "$NS" exec "$SFU0" -- stat -c '%s' "$MP4" 2>/dev/null || echo 0)
echo "  file=$MP4  size=$SIZE"
if [ "$SIZE" -gt 0 ]; then
  echo "PASS: recording MP4 written, size=$SIZE bytes"
else
  echo "FAIL: MP4 present but empty"
  exit 1
fi

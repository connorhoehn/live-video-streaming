#!/usr/bin/env bash
# End-to-end HLS validation:
#   1. create channel on sfu-0
#   2. start RTP ingest into sfu-0 (via /api/test/ingest + ffmpeg from tester)
#   3. wait 5s
#   4. curl /api/channels/:arn/hls/playlist.m3u8 → assert #EXTM3U
#   5. curl one .ts segment → assert Content-Length > 0
set -euo pipefail

NS=live-streaming
ADMIN_TOKEN=${ADMIN_TOKEN:-admin}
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
ROOM_ID=""  # filled after channel create
PARTICIPANT_ID="hls-test-$RANDOM"

echo "=== 1. create channel on sfu-0 ==="
CHAN=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
-H 'Content-Type: application/json' -d '{"name":"hls-test"}')
echo "  $CHAN"
ARN=$(echo "$CHAN" | jq -r '.arn')
ARN_ENC=$(printf '%s' "$ARN" | jq -sRr @uri)
ROOM_ID="$ARN"
echo "  arn=$ARN"

echo
echo "=== 2. POST /api/test/ingest on sfu-0 (roomId=arn so HLS finds the producer) ==="
INGEST=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -X POST "http://$SFU0_IP:3001/api/test/ingest" \
  -H 'Content-Type: application/json' \
  -d "{\"roomId\":\"$ROOM_ID\",\"participantId\":\"$PARTICIPANT_ID\"}")
echo "  $INGEST"
INGEST_PORT=$(echo "$INGEST" | jq -r '.rtpPort')
echo "  ingest port=$INGEST_PORT"

echo
echo "=== 3. start ffmpeg sender on tester → sfu-0:$INGEST_PORT ==="
kubectl -n "$NS" exec "$TESTER" -- /bin/sh -c "
  nohup ffmpeg -hide_banner -loglevel warning -re -f lavfi -i 'testsrc=size=320x240:rate=15' \
    -c:v libvpx -b:v 500k -deadline realtime -ssrc 11111111 -payload_type 100 \
    -an -t 30 -f rtp 'rtp://$SFU0_IP:$INGEST_PORT' >/tmp/hls-ingest.log 2>&1 &
"

echo
echo "=== 4. wait 5s for ingest + first HLS segment ==="
sleep 5

echo
echo "=== 5. GET playlist.m3u8 (triggers HLS muxer ensureChannel) ==="
# Allow up to ~12s for ffmpeg to produce playlist.m3u8.
PLAYLIST=""
for i in $(seq 1 12); do
  HTTP=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -o /tmp/playlist.m3u8 -w '%{http_code}' \
    "http://$SFU0_IP:3001/api/channels/$ARN_ENC/hls/playlist.m3u8" || echo "000")
  PLAYLIST=$(kubectl -n "$NS" exec "$TESTER" -- cat /tmp/playlist.m3u8 2>/dev/null || true)
  if [ "$HTTP" = "200" ] && echo "$PLAYLIST" | grep -q '#EXTM3U'; then
    break
  fi
  echo "  attempt $i: http=$HTTP, retrying..."
  sleep 1
done
echo "--- playlist.m3u8 ---"
echo "$PLAYLIST"
echo "---------------------"

if ! echo "$PLAYLIST" | grep -q '#EXTM3U'; then
  echo "FAIL: playlist did not contain #EXTM3U"
  echo "--- sfu-0 HLS logs ---"
  kubectl -n "$NS" logs sfu-0 --tail=80 2>&1 | grep -E '\[HLS\]|\[CHAN\]|error|Error' || true
  exit 1
fi
echo "PASS: playlist returned #EXTM3U"

echo
echo "=== 6. GET first segment ==="
# Accept both standard HLS (.ts) and LL-HLS / fmp4 (.m4s + init.mp4).
SEG=$(echo "$PLAYLIST" | grep -E '\.(ts|m4s)$' | head -1)
if [ -z "$SEG" ]; then
  echo "FAIL: playlist has no .ts or .m4s segment yet"
  exit 1
fi
echo "  segment: $SEG"
SEG_HEADERS=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -o /tmp/seg.ts -D - -w '\nHTTP=%{http_code} SIZE=%{size_download}\n' \
  "http://$SFU0_IP:3001/api/channels/$ARN_ENC/hls/$SEG")
echo "$SEG_HEADERS"
SIZE=$(kubectl -n "$NS" exec "$TESTER" -- stat -c '%s' /tmp/seg.ts 2>/dev/null || echo 0)
echo "  segment bytes: $SIZE"

if [ "$SIZE" -gt 0 ]; then
  echo "PASS: segment Content-Length=$SIZE > 0"
else
  echo "FAIL: segment empty"
  exit 1
fi

echo
echo "ALL HLS CHECKS PASSED"

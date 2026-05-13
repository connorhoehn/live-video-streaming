#!/usr/bin/env bash
# End-to-end LL-HLS validation:
#   1. ensure HLS_LOW_LATENCY=true on sfu pods (via kubectl set env)
#   2. create channel on sfu-0
#   3. start RTP ingest into sfu-0 (via /api/test/ingest + ffmpeg from tester)
#   4. wait for first segment
#   5. curl playlist.m3u8?_HLS_msn=1 with timeout → assert #EXT-X-PART or partial markers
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
PARTICIPANT_ID="llhls-test-$RANDOM"

echo "=== 1. enable HLS_LOW_LATENCY=true on sfu statefulset ==="
kubectl -n "$NS" set env statefulset/sfu HLS_LOW_LATENCY=true >/dev/null
kubectl -n "$NS" rollout status statefulset/sfu --timeout=120s
SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}')

echo
echo "=== 2. create channel on sfu-0 ==="
CHAN=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
-H 'Content-Type: application/json' -d '{"name":"llhls-test"}')
echo "  $CHAN"
ARN=$(echo "$CHAN" | jq -r '.arn')
ARN_ENC=$(printf '%s' "$ARN" | jq -sRr @uri)
ROOM_ID="$ARN"
echo "  arn=$ARN"

echo
echo "=== 3. POST /api/test/ingest on sfu-0 ==="
INGEST=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -X POST "http://$SFU0_IP:3001/api/test/ingest" \
  -H 'Content-Type: application/json' \
  -d "{\"roomId\":\"$ROOM_ID\",\"participantId\":\"$PARTICIPANT_ID\"}")
echo "  $INGEST"
INGEST_PORT=$(echo "$INGEST" | jq -r '.rtpPort')

echo
echo "=== 4. start ffmpeg sender on tester → sfu-0:$INGEST_PORT ==="
kubectl -n "$NS" exec "$TESTER" -- /bin/sh -c "
  nohup ffmpeg -hide_banner -loglevel warning -re -f lavfi -i 'testsrc=size=320x240:rate=15' \
    -c:v libvpx -b:v 500k -deadline realtime -ssrc 11111111 -payload_type 100 \
    -an -t 30 -f rtp 'rtp://$SFU0_IP:$INGEST_PORT' >/tmp/llhls-ingest.log 2>&1 &
"

echo
echo "=== 5. wait 5s for first LL-HLS partials ==="
sleep 5

echo
echo "=== 6. GET playlist.m3u8?_HLS_msn=1 (blocking, 6s curl timeout) ==="
PLAYLIST=""
for i in $(seq 1 12); do
  HTTP=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS --max-time 6 \
    -o /tmp/llplaylist.m3u8 -w '%{http_code}' \
    "http://$SFU0_IP:3001/api/channels/$ARN_ENC/hls/playlist.m3u8?_HLS_msn=1" || echo "000")
  PLAYLIST=$(kubectl -n "$NS" exec "$TESTER" -- cat /tmp/llplaylist.m3u8 2>/dev/null || true)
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
  kubectl -n "$NS" logs sfu-0 --tail=80 2>&1 | grep -E '\[HLS\]|error|Error' || true
  exit 1
fi

if echo "$PLAYLIST" | grep -qE '#EXT-X-PART|#EXT-X-PART-INF|\.m4s'; then
  echo "PASS: playlist contains LL-HLS partial markers (#EXT-X-PART or .m4s segments)"
else
  echo "FAIL: playlist has no #EXT-X-PART / partial-segment markers"
  kubectl -n "$NS" logs sfu-0 --tail=80 2>&1 | grep -E '\[HLS\]|error|Error' || true
  exit 1
fi

echo
echo "ALL LL-HLS CHECKS PASSED"

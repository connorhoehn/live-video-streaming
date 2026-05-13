#!/usr/bin/env bash
# End-to-end DVR / time-shifted playback validation (Phase F6):
#   1. create channel with recordingConfiguration.enabled=true, destination=local
#   2. push RTP into sfu-0 via /api/test/ingest for ~8s (recording auto-starts)
#   3. stop the sender → tick loop finalizes the MP4
#   4. wait 5s for finalize
#   5. GET /api/channels/:arn/dvr/playlist.m3u8?from=<10s ago>&to=<now>
#   6. assert response 200, has #EXTM3U + at least one #EXTINF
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
SFU0=sfu-0
SFU0_IP=$(kubectl -n "$NS" get pod $SFU0 -o jsonpath='{.status.podIP}')
PARTICIPANT_ID="dvr-test-$RANDOM"

echo "=== 1. create channel with recording enabled ==="
CHAN=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
-H 'Content-Type: application/json' \
  -d '{"name":"dvr-test","recordingConfiguration":{"enabled":true,"destination":"local"}}')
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

WINDOW_START=$(date -u -d '10 seconds ago' '+%Y-%m-%dT%H:%M:%S.000Z' 2>/dev/null \
  || date -u -v-10S '+%Y-%m-%dT%H:%M:%S.000Z')

echo
echo "=== 3. push RTP for 8s → sfu-0:$INGEST_PORT ==="
kubectl -n "$NS" exec "$TESTER" -- /bin/sh -c "
  nohup ffmpeg -hide_banner -loglevel warning -re -f lavfi -i 'testsrc=size=320x240:rate=15' \
    -c:v libvpx -b:v 500k -deadline realtime -ssrc 11111111 -payload_type 100 \
    -an -t 8 -f rtp 'rtp://$SFU0_IP:$INGEST_PORT' >/tmp/dvr-ingest.log 2>&1 &
"

echo
echo "=== 4. wait 8s for capture ==="
sleep 8

echo
echo "=== 5. stop sender so tick-loop finalizes MP4 ==="
kubectl -n "$NS" exec "$TESTER" -- /bin/sh -c "pkill -f 'ffmpeg.*testsrc' || true"

echo
echo "=== 6. wait 5s for finalize ==="
sleep 5

WINDOW_END=$(date -u '+%Y-%m-%dT%H:%M:%S.999Z')
echo "  window: $WINDOW_START → $WINDOW_END"

echo
echo "=== 7. GET /dvr/playlist.m3u8 ==="
URL="http://$SFU0_IP:3001/api/channels/$ARN_ENC/dvr/playlist.m3u8?from=$WINDOW_START&to=$WINDOW_END"
RESP=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -o /tmp/dvr.m3u8 -w 'HTTP=%{http_code} CT=%{content_type}\n' "$URL")
echo "  $RESP"
HTTP=$(printf '%s' "$RESP" | sed 's/^HTTP=//' | awk '{print $1}')
BODY=$(kubectl -n "$NS" exec "$TESTER" -- cat /tmp/dvr.m3u8 || true)
echo "--- playlist ---"
echo "$BODY"
echo "----------------"

echo
echo "=== sfu-0 [REC] / [DVR] logs ==="
kubectl -n "$NS" logs "$SFU0" --tail=200 2>&1 | grep -E '\[REC|\[DVR' | tail -30 || true

if [ "$HTTP" != "200" ]; then
  echo "FAIL: dvr playlist http=$HTTP"
  exit 1
fi
if ! printf '%s' "$BODY" | grep -q '^#EXTM3U'; then
  echo "FAIL: response missing #EXTM3U"
  exit 1
fi
EXTINF_COUNT=$(printf '%s' "$BODY" | grep -c '^#EXTINF' || true)
if [ "$EXTINF_COUNT" -lt 1 ]; then
  echo "FAIL: no #EXTINF entries in playlist"
  exit 1
fi

echo "PASS: dvr playlist returned with $EXTINF_COUNT segment entry/entries"

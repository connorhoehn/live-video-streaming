#!/usr/bin/env bash
# End-to-end thumbnails validation (Phase F1):
#   1. create channel (defaults to thumbnailConfig.enabled=true, intervalSeconds=10)
#   2. push RTP into sfu-0 via /api/test/ingest (thumbnailManager auto-starts)
#   3. wait 12s for first JPEG to be written
#   4. GET /api/channels/:arn/thumbnail.jpg → assert image/jpeg + size > 0
#   5. wait 10s, GET again → assert payload differs (testsrc animates)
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
PARTICIPANT_ID="thumb-test-$RANDOM"

echo "=== 1. create channel (thumbnails enabled by default, 3s interval) ==="
CHAN=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
-H 'Content-Type: application/json' \
  -d '{"name":"thumb-test","thumbnailConfig":{"enabled":true,"intervalSeconds":3}}')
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
echo "=== 3. start ffmpeg sender on tester (45s cap) → sfu-0:$INGEST_PORT ==="
kubectl -n "$NS" exec "$TESTER" -- /bin/sh -c "
  nohup ffmpeg -hide_banner -loglevel warning -re -f lavfi -i 'testsrc=size=320x240:rate=15' \
    -c:v libvpx -b:v 500k -deadline realtime -ssrc 11111111 -payload_type 100 \
    -an -t 45 -f rtp 'rtp://$SFU0_IP:$INGEST_PORT' >/tmp/thumb-ingest.log 2>&1 &
"

echo
echo "=== 4. wait 12s for first thumbnail to land ==="
sleep 12

echo
echo "=== 5. GET /thumbnail.jpg (1st fetch) ==="
HDR1=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -o /tmp/thumb1.jpg -D - -w '\nHTTP=%{http_code} CT=%{content_type} SIZE=%{size_download}\n' \
  "http://$SFU0_IP:3001/api/channels/$ARN_ENC/thumbnail.jpg")
echo "$HDR1"
HTTP1=$(printf '%s' "$HDR1" | grep -E '^HTTP=' | tail -1 | sed 's/^HTTP=//' | awk '{print $1}')
SIZE1=$(kubectl -n "$NS" exec "$TESTER" -- stat -c '%s' /tmp/thumb1.jpg 2>/dev/null || echo 0)
CT1=$(printf '%s' "$HDR1" | tr -d '\r' | grep -i '^content-type:' | head -1 | awk '{print $2}')

if [ "$HTTP1" != "200" ]; then
  echo "FAIL: first fetch http=$HTTP1"
  echo "--- sfu-0 [THUMB] logs ---"
  kubectl -n "$NS" logs $SFU0 --tail=120 2>&1 | grep -E '\[THUMB' | tail -30 || true
  exit 1
fi
if [ "$SIZE1" -le 0 ]; then
  echo "FAIL: first fetch empty"
  exit 1
fi
case "$CT1" in
  image/jpeg*) echo "  Content-Type ok: $CT1";;
  *) echo "FAIL: expected image/jpeg, got '$CT1'"; exit 1;;
esac
echo "PASS: first thumbnail size=$SIZE1 bytes"

echo
echo "=== 6. wait 10s for next interval; refetch and compare ==="
sleep 10

HDR2=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -o /tmp/thumb2.jpg -D - -w '\nHTTP=%{http_code} CT=%{content_type} SIZE=%{size_download}\n' \
  "http://$SFU0_IP:3001/api/channels/$ARN_ENC/thumbnail.jpg")
echo "$HDR2"
HTTP2=$(printf '%s' "$HDR2" | grep -E '^HTTP=' | tail -1 | sed 's/^HTTP=//' | awk '{print $1}')
SIZE2=$(kubectl -n "$NS" exec "$TESTER" -- stat -c '%s' /tmp/thumb2.jpg 2>/dev/null || echo 0)

if [ "$HTTP2" != "200" ] || [ "$SIZE2" -le 0 ]; then
  echo "FAIL: second fetch http=$HTTP2 size=$SIZE2"
  exit 1
fi

DIFF=$(kubectl -n "$NS" exec "$TESTER" -- /bin/sh -c "cmp -s /tmp/thumb1.jpg /tmp/thumb2.jpg && echo same || echo diff")
echo "  bytewise compare: $DIFF"

echo
echo "=== sfu-0 [THUMB] logs ==="
kubectl -n "$NS" logs $SFU0 --tail=200 2>&1 | grep -E '\[THUMB' | tail -30 || true

if [ "$DIFF" = "diff" ]; then
  echo "PASS: thumbnail refreshed (sizes ${SIZE1} → ${SIZE2})"
  echo "ALL THUMBNAIL CHECKS PASSED"
else
  echo "FAIL: thumbnail did not update between fetches"
  exit 1
fi

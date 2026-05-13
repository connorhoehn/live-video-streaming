#!/usr/bin/env bash
# Phase F5: WebSocket push for stream state changes.
# Connect to sfu-0's socket.io, subscribe-channel, trigger an ingest,
# assert producer.added arrives within 5s.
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

echo "=== 1. create channel on sfu-0 ==="
CHAN=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
-H 'Content-Type: application/json' -d '{"name":"ws-test"}')
echo "  $CHAN"
ARN=$(echo "$CHAN" | jq -r '.arn')
echo "  arn=$ARN"

# Run the ws subscriber inside sfu-0 (it has node + socket.io-client deps).
# It writes the result to /tmp/ws-result.json — we read it after triggering ingest.
echo
echo "=== 2. start ws subscriber on sfu-0 (background) ==="
kubectl -n "$NS" exec sfu-0 -- /bin/sh -c "cat >/tmp/ws-sub.js <<'JS'
const io = require('socket.io-client');
const fs = require('fs');
const ARN = process.env.WS_ARN;
const RESULT = '/tmp/ws-result.json';
fs.writeFileSync(RESULT, JSON.stringify({status: 'starting'}));
const sock = io('http://localhost:3001', { transports: ['websocket'], reconnection: false });
let snapshotted = false;
const timeout = setTimeout(() => {
  fs.writeFileSync(RESULT, JSON.stringify({status: 'timeout', snapshotted}));
  process.exit(2);
}, 15000);
sock.on('connect', () => {
  sock.emit('subscribe-channel', { arn: ARN }, (ack) => {
    fs.writeFileSync(RESULT, JSON.stringify({status: 'subscribed', ack}));
  });
});
sock.on('channel-snapshot', (snap) => {
  snapshotted = true;
});
sock.on('stream-event', (evt) => {
  if (evt.type === 'producer.added' && evt.channelArn === ARN) {
    clearTimeout(timeout);
    fs.writeFileSync(RESULT, JSON.stringify({status: 'received', event: evt, snapshotted}));
    setTimeout(() => process.exit(0), 100);
  }
});
sock.on('connect_error', (e) => {
  fs.writeFileSync(RESULT, JSON.stringify({status: 'connect_error', err: e.message}));
});
JS
WS_ARN='$ARN' nohup node /tmp/ws-sub.js >/tmp/ws-sub.log 2>&1 &
echo \$! >/tmp/ws-sub.pid"

echo
echo "=== 3. wait 2s for ws subscribe ==="
sleep 2

echo
echo "=== 4. trigger producer via /api/test/ingest (roomId=arn) ==="
PARTICIPANT_ID="ws-test-$(date +%s)"
ARN_JSON=$(printf '%s' "$ARN" | jq -Rs .)
INGEST=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -X POST "http://$SFU0_IP:3001/api/test/ingest" \
  -H 'Content-Type: application/json' \
  -d "{\"roomId\": $ARN_JSON, \"participantId\": \"$PARTICIPANT_ID\"}")
echo "  $INGEST"

echo
echo "=== 5. wait up to 5s for stream-event ==="
for _ in $(seq 1 25); do
  RESULT=$(kubectl -n "$NS" exec sfu-0 -- cat /tmp/ws-result.json 2>/dev/null || echo '{}')
  STATUS=$(echo "$RESULT" | jq -r '.status // "none"')
  if [ "$STATUS" = "received" ]; then break; fi
  sleep 0.2
done

echo
echo "=== ws-result ==="
echo "$RESULT" | jq .

echo
echo "=== ws-sub.log ==="
kubectl -n "$NS" exec sfu-0 -- cat /tmp/ws-sub.log 2>/dev/null || true

# Cleanup
kubectl -n "$NS" exec sfu-0 -- /bin/sh -c "kill \$(cat /tmp/ws-sub.pid 2>/dev/null) 2>/dev/null || true" || true

if [ "$STATUS" = "received" ]; then
  echo "✅ WS push OK — received producer.added for $ARN"
else
  echo "❌ FAIL: status=$STATUS — expected 'received'"
  exit 1
fi

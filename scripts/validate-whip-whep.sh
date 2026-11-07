#!/usr/bin/env bash
# End-to-end: create channel → ffmpeg WHIP push → verify fan-out → ffmpeg WHEP pull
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
-H 'Content-Type: application/json' -d '{"name":"hangout-test"}')
echo "  $CHAN"
ARN=$(echo "$CHAN" | jq -r '.arn')
KEY=$(echo "$CHAN" | jq -r '.streamKey')
ARN_ENC=$(printf '%s' "$ARN" | jq -sRr @uri)
echo "  arn=$ARN  key=$KEY"

echo
echo "=== 2. ffmpeg WHIP push to sfu-0 ==="
kubectl -n "$NS" exec "$TESTER" -- /bin/sh -c "
  nohup ffmpeg -hide_banner -loglevel info -re -f lavfi -i 'testsrc=size=320x240:rate=15' \
    -c:v libvpx -b:v 800k -deadline realtime \
    -f whip -authorization '$KEY' \
    'http://$SFU0_IP:3001/api/channels/$ARN_ENC/whip' \
    >/tmp/whip.log 2>&1 &
"

echo
echo "=== 3. wait 6s for WHIP handshake + fan-out ==="
sleep 6

echo
echo "=== 4. local producers on sfu-0 ==="
kubectl -n "$NS" exec "$TESTER" -- curl -sS "http://$SFU0_IP:3001/api/channels/$ARN_ENC/producers" | jq .

echo
echo "=== 5. piped producers on sfu-1 ==="
kubectl -n "$NS" exec "$TESTER" -- curl -sS "http://$SFU1_IP:3001/api/mesh/pipe/producers" | jq .

echo
echo "=== 6. ffmpeg WHEP pull on sfu-1 → /tmp/whep.mp4 ==="
kubectl -n "$NS" exec "$TESTER" -- /bin/sh -c "
  rm -f /tmp/whep.mp4
  timeout 8 ffmpeg -hide_banner -loglevel warning -y \
    -f whep -i 'http://$SFU1_IP:3001/api/channels/$ARN_ENC/whep' \
    -t 6 -c copy /tmp/whep.mp4 >/tmp/whep.log 2>&1 || true
  ls -l /tmp/whep.mp4 2>/dev/null || echo '  (no whep output)'
"

echo
echo "=== whip.log (tail) ==="
kubectl -n "$NS" exec "$TESTER" -- tail -20 /tmp/whip.log 2>/dev/null || true
echo
echo "=== whep.log (tail) ==="
kubectl -n "$NS" exec "$TESTER" -- tail -20 /tmp/whep.log 2>/dev/null || true
echo
echo "=== sfu logs ==="
for i in 0 1; do
  echo "--- sfu-$i (recent WHIP/WHEP/MESH) ---"
  kubectl -n "$NS" logs sfu-$i --tail=200 2>&1 | grep -E '\[WHIP\]|\[WHEP\]|\[MESH\]|\[CHAN\]|error|Error' | tail -20 || true
done

SIZE=$(kubectl -n "$NS" exec "$TESTER" -- stat -c '%s' /tmp/whep.mp4 2>/dev/null || echo 0)
echo
if [ "$SIZE" -gt 1000 ]; then
  echo "✅ WHIP→WHEP OK — $SIZE bytes captured by ffmpeg WHEP receiver"
else
  echo "⚠️  WHEP capture small/empty ($SIZE bytes) — check whep.log; mesh fan-out logs above"
fi

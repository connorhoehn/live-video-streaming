#!/usr/bin/env bash
# End-to-end EventBridge envelope validation (Phase G5):
#   1. set WEBHOOK_FORMAT=eventbridge on sfu statefulset
#   2. start a tiny node http sink on the wcli pod (captures POST body to /tmp/sink.json)
#   3. create channel with webhookUrl pointing to http://<wcli-ip>:8080/sink
#   4. POST /api/test/ingest to fire stream.started
#   5. wait 2s, read sink payload, assert "source":"aws.ivs" + "detail-type":"IVS Stream State Change"
#   6. cleanup: unset env, kill sink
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
WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}')
WCLI_IP=$(kubectl -n "$NS" get pod "$WCLI" -o jsonpath='{.status.podIP}')
PARTICIPANT_ID="eb-test-$RANDOM"

cleanup() {
  echo
  echo "=== cleanup: unset WEBHOOK_FORMAT, kill sink ==="
  kubectl -n "$NS" set env statefulset/sfu WEBHOOK_FORMAT- >/dev/null 2>&1 || true
  kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c 'pkill -f sink-server.js || true' >/dev/null 2>&1 || true
  kubectl -n "$NS" exec "$WCLI" -- rm -f /tmp/sink.json /tmp/sink-server.js /tmp/sink.log >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "=== 1. set WEBHOOK_FORMAT=eventbridge on sfu statefulset ==="
kubectl -n "$NS" set env statefulset/sfu WEBHOOK_FORMAT=eventbridge >/dev/null
kubectl -n "$NS" rollout status statefulset/sfu --timeout=120s
SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}')

echo
echo "=== 2. start http sink on wcli ($WCLI_IP:8080) ==="
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c 'cat > /tmp/sink-server.js <<EOF
const http = require("http");
const fs = require("fs");
http.createServer((req, res) => {
  let body = "";
  req.on("data", c => body += c);
  req.on("end", () => {
    fs.writeFileSync("/tmp/sink.json", body);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{\"ok\":true}");
  });
}).listen(8080, "0.0.0.0");
EOF'
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c 'nohup node /tmp/sink-server.js >/tmp/sink.log 2>&1 &'
sleep 2

echo
echo "=== 3. create channel with webhookUrl=http://$WCLI_IP:8080/sink ==="
CHAN=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
-H 'Content-Type: application/json' \
  -d "{\"name\":\"eb-test\",\"webhookUrl\":\"http://$WCLI_IP:8080/sink\"}")
echo "  $CHAN"
ARN=$(echo "$CHAN" | jq -r '.arn')
echo "  arn=$ARN"

echo
echo "=== 4. POST /api/test/ingest (fires stream.started) ==="
INGEST=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -X POST "http://$SFU0_IP:3001/api/test/ingest" \
  -H 'Content-Type: application/json' \
  -d "{\"roomId\":\"$ARN\",\"participantId\":\"$PARTICIPANT_ID\"}")
echo "  $INGEST"

echo
echo "=== 5. wait 2s, read captured payload ==="
sleep 2
PAYLOAD=$(kubectl -n "$NS" exec "$WCLI" -- cat /tmp/sink.json 2>/dev/null || echo '')
echo "  $PAYLOAD"

if [ -z "$PAYLOAD" ]; then
  echo "FAIL: sink captured no payload"
  exit 1
fi

SOURCE=$(echo "$PAYLOAD" | jq -r '.source // empty')
DETAIL_TYPE=$(echo "$PAYLOAD" | jq -r '."detail-type" // empty')

if [ "$SOURCE" != "aws.ivs" ]; then
  echo "FAIL: expected source=aws.ivs, got '$SOURCE'"
  exit 1
fi
if [ "$DETAIL_TYPE" != "IVS Stream State Change" ]; then
  echo "FAIL: expected detail-type='IVS Stream State Change', got '$DETAIL_TYPE'"
  exit 1
fi

echo
echo "PASS: EventBridge envelope present (source=$SOURCE detail-type='$DETAIL_TYPE')"
echo "ALL EVENTBRIDGE CHECKS PASSED"

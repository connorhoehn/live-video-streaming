#!/usr/bin/env bash
# Phase G7: Browser-based broadcast studio at /admin/studio.html.
# Curl http://sfu-0:3001/admin/studio.html from tester pod, assert 200 + HTML
# body contains <title> and the word "Studio".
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

TESTER=$(kubectl -n "$NS" get pod -l app=tester -o jsonpath='{.items[0].metadata.name}')
SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}')

echo "tester=$TESTER  sfu-0=$SFU0_IP"

echo
echo "=== 1. GET http://$SFU0_IP:3001/admin/studio.html ==="
HDR=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -o /tmp/studio.html -D - \
  -w '\nHTTP=%{http_code} CT=%{content_type} SIZE=%{size_download}\n' \
  "http://$SFU0_IP:3001/admin/studio.html")
echo "$HDR"
HTTP=$(printf '%s' "$HDR" | grep -E '^HTTP=' | tail -1 | awk '{print $1}' | sed 's/^HTTP=//')

if [ "$HTTP" != "200" ]; then
  echo "FAIL: expected 200, got $HTTP"
  exit 1
fi

echo
echo "=== 2. assert <title> present ==="
if ! kubectl -n "$NS" exec "$TESTER" -- grep -q '<title>' /tmp/studio.html; then
  echo "FAIL: response is not HTML (no <title>)"
  exit 1
fi
echo "  ok"

echo
echo "=== 3. assert body contains \"Studio\" ==="
if ! kubectl -n "$NS" exec "$TESTER" -- grep -q 'Studio' /tmp/studio.html; then
  echo "FAIL: HTML body does not contain \"Studio\""
  exit 1
fi
echo "  ok"

echo
echo "PASS: /admin/studio.html returns 200 HTML with <title> and Studio"

#!/usr/bin/env bash
# Phase F2: Ops dashboard SPA at /admin.
# Curl http://sfu-0:3001/admin/ from tester pod, assert 200 + HTML body
# contains <title> and the word "Channels".
set -euo pipefail

NS=live-streaming
TESTER=$(kubectl -n "$NS" get pod -l app=tester -o jsonpath='{.items[0].metadata.name}')
SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}')

echo "tester=$TESTER  sfu-0=$SFU0_IP"

echo
echo "=== 1. GET http://$SFU0_IP:3001/admin/ ==="
HDR=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -o /tmp/admin.html -D - \
  -w '\nHTTP=%{http_code} CT=%{content_type} SIZE=%{size_download}\n' \
  "http://$SFU0_IP:3001/admin/")
echo "$HDR"
HTTP=$(printf '%s' "$HDR" | grep -E '^HTTP=' | tail -1 | awk '{print $1}' | sed 's/^HTTP=//')

if [ "$HTTP" != "200" ]; then
  echo "FAIL: expected 200, got $HTTP"
  exit 1
fi

echo
echo "=== 2. assert <title> present ==="
if ! kubectl -n "$NS" exec "$TESTER" -- grep -q '<title>' /tmp/admin.html; then
  echo "FAIL: response is not HTML (no <title>)"
  exit 1
fi
echo "  ok"

echo
echo "=== 3. assert body contains \"Channels\" ==="
if ! kubectl -n "$NS" exec "$TESTER" -- grep -q 'Channels' /tmp/admin.html; then
  echo "FAIL: HTML body does not contain \"Channels\""
  exit 1
fi
echo "  ok"

echo
echo "PASS: /admin/ returns 200 HTML with <title> and Channels"

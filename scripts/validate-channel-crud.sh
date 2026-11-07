#!/usr/bin/env bash
# Proves the channel resource CRUD round-trip is intact:
#   POST   /api/channels                → 201 + {arn, streamKey}
#   GET    /api/channels/:arn           → 200 + matching name
#   GET    /api/channels                → list includes arn
#   DELETE /api/channels/:arn           → 200/204
#   GET    /api/channels/:arn           → 404 after delete
#
# Closes the gap that channelStore.js + channels/index.js had only unit-test
# coverage of CRUD plumbing.  Mirrors validate-cross-pod-watch.sh structure.

set -euo pipefail

NS=${NS:-live-streaming}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"

if [ -t 1 ]; then
  G='\033[32m'; R='\033[31m'; Y='\033[33m'; B='\033[36m'; D='\033[2m'; N='\033[0m'
else
  G= R= Y= B= D= N=
fi
PASSC=0
FAILC=0
ok()   { printf "  ${G}✓${N} %s\n" "$1"; PASSC=$((PASSC+1)); }
bad()  { printf "  ${R}✗${N} %s\n" "$1"; FAILC=$((FAILC+1)); }
note() { printf "  ${D}%s${N}\n" "$1"; }
hdr()  { printf "\n${B}== %s ==${N}\n" "$1"; }

command -v kubectl >/dev/null 2>&1 || { printf "ERROR: kubectl missing\n" >&2; exit 2; }
command -v jq      >/dev/null 2>&1 || { printf "ERROR: jq missing\n" >&2; exit 2; }

WCLI=""; ARN=""; SFU0_IP=""; SUMMARY="(no summary)"

cleanup() {
  set +e
  hdr "cleanup"
  # Idempotent — delete may already have happened in the test.
  if [ -n "$ARN" ] && [ -n "$SFU0_IP" ] && [ -n "$WCLI" ]; then
    ARN_ENC_C=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
    kubectl -n "$NS" exec "$WCLI" -- \
      curl -sS --max-time 4 -X DELETE "http://$SFU0_IP:3001/api/channels/$ARN_ENC_C" \
      -H "Authorization: Bearer $ADMIN_TOKEN" -o /dev/null >/dev/null 2>&1
  fi
  printf "\n${B}== final ==${N}\n  %s\n" "$SUMMARY"
}
trap cleanup EXIT

hdr "1. discover wcli + sfu-0"
WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
[ -z "$WCLI" ] && { bad "wcli pod missing"; SUMMARY="FAIL: wcli missing"; exit 1; }
ok "wcli=$WCLI"
SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
[ -z "$SFU0_IP" ] && { bad "sfu-0 missing"; SUMMARY="FAIL: sfu-0 missing"; exit 1; }
ok "sfu-0=$SFU0_IP"

CH_NAME="crud-test-$(date +%s)"

hdr "2. POST /api/channels"
RESP=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -o /tmp/crud-create.json -w '%{http_code}' \
  -X POST "http://$SFU0_IP:3001/api/channels" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d "{\"name\":\"$CH_NAME\"}" 2>/dev/null || echo '000')
BODY=$(kubectl -n "$NS" exec "$WCLI" -- cat /tmp/crud-create.json 2>/dev/null || echo '{}')
if [ "$RESP" = "201" ]; then
  ok "POST returned 201"
else
  bad "POST returned $RESP (body=$BODY)"
  SUMMARY="FAIL: channel POST not 201 (got $RESP)"; exit 1
fi
ARN=$(echo "$BODY" | jq -r '.arn // empty' 2>/dev/null || true)
if [ -z "$ARN" ]; then
  bad "no arn in response: $BODY"; SUMMARY="FAIL: missing arn"; exit 1
fi
ARN_ENC=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
ok "arn=$ARN"

hdr "3. GET /api/channels/:arn"
GET1=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -o /tmp/crud-get.json -w '%{http_code}' \
  "http://$SFU0_IP:3001/api/channels/$ARN_ENC" \
  -H "Authorization: Bearer $ADMIN_TOKEN" 2>/dev/null || echo '000')
GBODY=$(kubectl -n "$NS" exec "$WCLI" -- cat /tmp/crud-get.json 2>/dev/null || echo '{}')
if [ "$GET1" = "200" ]; then ok "GET returned 200"; else bad "GET returned $GET1"; SUMMARY="FAIL: GET not 200"; exit 1; fi
GOT_NAME=$(echo "$GBODY" | jq -r '.name // empty' 2>/dev/null || true)
if [ "$GOT_NAME" = "$CH_NAME" ]; then
  ok "name matches ($GOT_NAME)"
else
  bad "name mismatch: got='$GOT_NAME' want='$CH_NAME'"; SUMMARY="FAIL: name mismatch"; exit 1
fi

hdr "4. GET /api/channels list includes arn"
LIST=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS "http://$SFU0_IP:3001/api/channels" \
  -H "Authorization: Bearer $ADMIN_TOKEN" 2>/dev/null || echo '[]')
HIT=$(echo "$LIST" | jq --arg a "$ARN" '[.[] | select(.arn==$a)] | length' 2>/dev/null || echo 0)
if [ "${HIT:-0}" -ge 1 ]; then
  ok "list contains arn"
else
  bad "list does not contain arn ($ARN)"
  SUMMARY="FAIL: list missing arn"; exit 1
fi

hdr "5. DELETE /api/channels/:arn"
DEL=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -o /dev/null -w '%{http_code}' \
  -X DELETE "http://$SFU0_IP:3001/api/channels/$ARN_ENC" \
  -H "Authorization: Bearer $ADMIN_TOKEN" 2>/dev/null || echo '000')
case "$DEL" in
  200|204) ok "DELETE returned $DEL" ;;
  *)       bad "DELETE returned $DEL"; SUMMARY="FAIL: DELETE not 200/204"; exit 1 ;;
esac

hdr "6. GET after delete → 404"
GET2=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -o /dev/null -w '%{http_code}' \
  "http://$SFU0_IP:3001/api/channels/$ARN_ENC" \
  -H "Authorization: Bearer $ADMIN_TOKEN" 2>/dev/null || echo '000')
if [ "$GET2" = "404" ]; then
  ok "GET after delete returned 404"
  ARN=""  # disable cleanup re-delete
else
  bad "GET after delete returned $GET2 (expected 404)"
  SUMMARY="FAIL: deleted channel still resolves"; exit 1
fi

hdr "summary"
if [ "$FAILC" -eq 0 ]; then
  printf "  ${G}✅ CHANNEL CRUD ROUND-TRIP OK${N}  pass=%d fail=%d\n" "$PASSC" "$FAILC"
  SUMMARY="PASS: create→get→list→delete→404 all green"
  exit 0
else
  printf "  ${R}✗ CRUD FAILURES${N}  pass=%d fail=%d\n" "$PASSC" "$FAILC"
  SUMMARY="FAIL: CRUD round-trip broke at step ${FAILC}"
  exit 1
fi

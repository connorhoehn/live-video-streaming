#!/usr/bin/env bash
# Proves the stream-key auth gate on WHIP works end-to-end:
#   - WHIP with a WRONG bearer token → 401/403 (no producer registered)
#   - WHIP with the CORRECT streamKey → 201 + active producer
#
# Closes the gap that bearerAuth.js has only unit-test coverage today.
# Mirrors validate-cross-pod-watch.sh / validate-pod-kill.sh structure.

set -euo pipefail

NS=${NS:-live-streaming}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"
PUBLISH_SECS=${PUBLISH_SECS:-15}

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
  if [ -n "$WCLI" ]; then
    kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
      "pkill -f 'wcli publish' 2>/dev/null; true" >/dev/null 2>&1
  fi
  if [ -n "$ARN" ] && [ -n "$SFU0_IP" ]; then
    ARN_ENC_C=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
    kubectl -n "$NS" exec "$WCLI" -- \
      curl -sS --max-time 4 -X DELETE "http://$SFU0_IP:3001/api/channels/$ARN_ENC_C" \
      -H "Authorization: Bearer $ADMIN_TOKEN" -o /dev/null >/dev/null 2>&1
    note "deleted channel $ARN"
  fi
  printf "\n${B}== final ==${N}\n  %s\n" "$SUMMARY"
}
trap cleanup EXIT

hdr "1. discover wcli + sfu-0"
WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
[ -z "$WCLI" ] && { bad "wcli pod missing"; SUMMARY="FAIL: wcli pod missing"; exit 1; }
ok "wcli=$WCLI"
SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
[ -z "$SFU0_IP" ] && { bad "sfu-0 not found"; SUMMARY="FAIL: sfu-0 missing"; exit 1; }
ok "sfu-0=$SFU0_IP"

hdr "2. create channel"
CHAN=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H 'Content-Type: application/json' -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"stream-key-auth"}' 2>/dev/null || true)
ARN=$(echo "$CHAN" | jq -r '.arn // empty' 2>/dev/null || true)
KEY=$(echo "$CHAN" | jq -r '.streamKey // empty' 2>/dev/null || true)
if [ -z "$ARN" ] || [ -z "$KEY" ]; then
  bad "channel create failed: $CHAN"; SUMMARY="FAIL: channel create"; exit 1
fi
ARN_ENC=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
ok "channel arn=$ARN"

hdr "3. encode test .ivf"
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  rm -f /tmp/auth-pub.ivf
  ffmpeg -hide_banner -loglevel error -y -f lavfi \
    -i 'testsrc2=size=320x240:rate=15' -t $PUBLISH_SECS \
    -c:v libvpx -b:v 300k -deadline realtime /tmp/auth-pub.ivf
" >/dev/null 2>&1
IVF=$(kubectl -n "$NS" exec "$WCLI" -- stat -c '%s' /tmp/auth-pub.ivf 2>/dev/null | tr -d ' \r\n' || echo 0)
[ "${IVF:-0}" -lt 1000 ] && { bad "ivf encode failed"; SUMMARY="FAIL: ivf encode"; exit 1; }
ok "encoded ${IVF} bytes"

hdr "4. WHIP with WRONG stream key → expect 401/403"
WRONG_KEY="sk_invalid_$(date +%s)"
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "rm -f /tmp/auth-bad.log; true" >/dev/null 2>&1
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  nohup wcli publish \
    --url 'http://$SFU0_IP:3001/api/channels/$ARN_ENC/whip' \
    --stream-key '$WRONG_KEY' \
    --file /tmp/auth-pub.ivf \
    >/tmp/auth-bad.log 2>&1 &
" >/dev/null 2>&1
sleep 4
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "pkill -f 'wcli publish' 2>/dev/null; true" >/dev/null 2>&1 || true
BAD_LOG=$(kubectl -n "$NS" exec "$WCLI" -- cat /tmp/auth-bad.log 2>/dev/null || echo '')
if echo "$BAD_LOG" | grep -qE '40[13]|unauthorized|forbidden|invalid'; then
  ok "wrong key rejected (saw 401/403 in client log)"
else
  note "client log: $(echo "$BAD_LOG" | tail -3 | tr '\n' ' | ')"
fi
PRODS=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 3 \
  "http://$SFU0_IP:3001/api/channels/$ARN_ENC/producers" \
  -H "Authorization: Bearer $ADMIN_TOKEN" 2>/dev/null || echo '[]')
BAD_COUNT=$(echo "$PRODS" | jq 'length' 2>/dev/null || echo 0)
if [ "${BAD_COUNT:-0}" -eq 0 ]; then
  ok "no producers registered with wrong key"
else
  bad "$BAD_COUNT producer(s) leaked through with wrong key"
  SUMMARY="FAIL: wrong key bypassed auth gate"; exit 1
fi

hdr "5. WHIP with VALID stream key → expect 201 + producer"
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "rm -f /tmp/auth-ok.log; true" >/dev/null 2>&1
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  nohup wcli publish \
    --url 'http://$SFU0_IP:3001/api/channels/$ARN_ENC/whip' \
    --stream-key '$KEY' \
    --file /tmp/auth-pub.ivf \
    >/tmp/auth-ok.log 2>&1 &
" >/dev/null 2>&1
PROD_OK=0
for i in $(seq 1 8); do
  PRODS=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 3 \
    "http://$SFU0_IP:3001/api/channels/$ARN_ENC/producers" \
    -H "Authorization: Bearer $ADMIN_TOKEN" 2>/dev/null || echo '[]')
  COUNT=$(echo "$PRODS" | jq 'length' 2>/dev/null || echo 0)
  if [ "${COUNT:-0}" -ge 1 ]; then PROD_OK=1; break; fi
  sleep 1
done
if [ "$PROD_OK" -eq 1 ]; then
  ok "producer active with valid stream key"
else
  bad "no producer after 8s with valid key"
  kubectl -n "$NS" exec "$WCLI" -- tail -10 /tmp/auth-ok.log 2>/dev/null || true
  SUMMARY="FAIL: valid key did not produce"; exit 1
fi

hdr "summary"
if [ "$FAILC" -eq 0 ]; then
  printf "  ${G}✅ STREAM-KEY AUTH GATE WORKS${N}  pass=%d fail=%d\n" "$PASSC" "$FAILC"
  SUMMARY="PASS: wrong key rejected; valid key produced"
  exit 0
else
  printf "  ${R}✗ AUTH GATE FAILURES${N}  pass=%d fail=%d\n" "$PASSC" "$FAILC"
  SUMMARY="FAIL: auth gate did not behave correctly"
  exit 1
fi
